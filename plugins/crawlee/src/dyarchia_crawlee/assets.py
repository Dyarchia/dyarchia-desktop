"""The images and diagrams a page shows, kept beside its markdown when a profile asks for them.

Text extraction keeps what a page says and drops what it draws. A profile with `assets: true` keeps
both: every image the page references, from its HTML or from the image links in its markdown twin,
and every inline SVG large enough to be a figure rather than an icon, which is how a rendered
Mermaid or PlantUML diagram reaches the page. Diagrams written as code in a markdown twin are text
and are already in the page.

Files land under `assets/` in the snapshot directory, mirroring the asset's own URL, and an inline
figure under the path of the page that draws it. An asset already on disk is not fetched again, so
a round costs one request per new image, and a file no page references any more is removed with
the round that stopped referencing it.

`assets.json` is how a reader shows them without the stored page being touched: keyed by each
page's file, relative to the snapshot directory, it lists `{ref, url, path}` for an image the
page names, `ref` exactly as a markdown renderer reads it out of the page, and `{path}` alone for
a figure the page draws inline and so never names. Pages are kept as fetched, so a publisher's
markdown twin stays as published and its hash only moves when the publisher moves it.
"""

from __future__ import annotations

import hashlib
import html
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING
from urllib.parse import unquote, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

from dyarchia_crawlee.models import ScrapedItem
from dyarchia_crawlee.urls import snapshot_relative_path, strip_suffix

if TYPE_CHECKING:
    from dyarchia_crawlee.extraction.dom import DomAdapter

ASSETS_DIRNAME = 'assets'
PAGES_DIRNAME = 'pages'
INDEX_FILE = 'assets.json'
ASSET_URLS = 'assets'
FIGURES = 'figures'
MAX_BYTES = 25 * 1024 * 1024
MIN_FIGURE_CHARS = 2000
WORKERS = 8
RETRIES = 1
RETRY_PAUSE = 2.0

_MARKDOWN_IMAGE = re.compile(r'!\[[^\]]*\]\(\s*<?([^)\s>]+)')
_HTML_IMAGE = re.compile(r'''<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)''', re.IGNORECASE)
_UNSAFE = re.compile(r'[^A-Za-z0-9._-]+')
_ESCAPED = re.compile(r'\\([!-/:-@\[-`{-~])')
_EXTENSIONS = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/avif': '.avif',
    'image/svg+xml': '.svg',
    'image/x-icon': '.ico',
}
_SKIPPED_ANCESTORS = ('nav', 'header', 'footer', 'button')
_LABELS = ('text', 'foreignObject', 'foreignobject')


def _usable(url: str) -> bool:
    return urlparse(url).scheme in {'http', 'https'}


def asset_refs(page_url: str, content: str | None) -> list[dict[str, str]]:
    """Every image the page's text names, once each, in order: as written, and as an address.

    A markdown twin escapes punctuation in its links, `?fit=max\\&auto=format`, and a renderer
    reads the escape away, so `ref` is the unescaped form a reader finds in the rendered `src`.
    """
    if not content:
        return []
    found = [_ESCAPED.sub(r'\1', ref) for ref in _MARKDOWN_IMAGE.findall(content)]
    found += [html.unescape(ref) for ref in _HTML_IMAGE.findall(content)]
    refs: dict[str, dict[str, str]] = {}
    for ref in (value.strip() for value in found):
        url = urljoin(page_url, ref).split('#')[0]
        if ref and _usable(url) and ref not in refs:
            refs[ref] = {'ref': ref, 'url': url}
    return list(refs.values())


def _figures(markup: str, parser: str) -> list[str]:
    figures: list[str] = []
    for node in BeautifulSoup(markup, parser).find_all('svg'):
        if node.find_parent('svg') is not None or node.find_parent(_SKIPPED_ANCESTORS) is not None:
            continue
        if node.find(_LABELS) is None or node.find('image') is not None:
            continue
        drawn = str(node)
        if len(drawn) < MIN_FIGURE_CHARS:
            continue
        if 'xmlns=' not in drawn[:200]:
            drawn = drawn.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"', 1)
        figures.append(drawn)
    return figures


def inline_figures(dom: DomAdapter | None) -> list[str]:
    """The inline SVGs that are figures: labelled, self-contained, big enough, outside the chrome.

    A diagram says something, so it carries text, as `<text>` or, the way Mermaid draws its
    labels, as `<foreignObject>`; an animated ornament or an icon strip carries none, and one that
    pulls in raster `<image>`s is a collage of pictures that would not come along with it.

    The page is read twice when it holds a figure at all: quickly to find one, then by the HTML
    standard's own rules, which give SVG back its case. `viewBox` read as `viewbox` is an attribute
    no SVG viewer knows, and the figure would be drawn at the wrong size or not at all.
    """
    if dom is None:
        return []
    page = dom.html()
    if not _figures(page, 'lxml'):
        return []
    return _figures(page, 'html5lib')


def _asset_path(url: str, content_type: str) -> PurePosixPath:
    """Where an image is kept: its URL mirrored, with the extension its content type says.

    A query names a variant, a width or a format, so it becomes a short hash before the extension
    rather than words after it: the reader picks the type by the extension, and `x.png?fm=webp`
    is a webp, whatever the path calls it.
    """
    parsed = urlparse(url)
    parts = [_UNSAFE.sub('-', unquote(part)).strip('-.') or 'file' for part in parsed.path.split('/') if part]
    parts = [_UNSAFE.sub('-', parsed.netloc).strip('-.') or 'unknown-host', *(parts or ['file'])]
    name = PurePosixPath(parts[-1])
    extension = _EXTENSIONS.get(content_type) or name.suffix
    stem = name.stem if name.suffix else name.name
    if parsed.query:
        stem = f'{stem}-{hashlib.sha256(parsed.query.encode()).hexdigest()[:8]}'
    return PurePosixPath(ASSETS_DIRNAME, *parts[:-1], f'{stem}{extension}')


def missing_warning(failed: list[str]) -> list[str]:
    """One line for the round's report naming a few of the images that could not be fetched."""
    if not failed:
        return []
    sample = ', '.join(failed[:3])
    return [f'{len(failed)} images could not be fetched and are missing from assets/, such as {sample}.']


def _download(client: httpx.Client, url: str) -> tuple[bytes, str] | None:
    with client.stream('GET', url) as response:
        if response.status_code == 429 or response.status_code >= 500:
            raise httpx.TransportError(f'{response.status_code} for {url}')
        content_type = response.headers.get('content-type', '').split(';')[0].strip().lower()
        if response.status_code >= 400 or not content_type.startswith('image/'):
            return None
        if int(response.headers.get('content-length') or 0) > MAX_BYTES:
            return None
        body = b''
        for chunk in response.iter_bytes():
            body += chunk
            if len(body) > MAX_BYTES:
                return None
    return body, content_type


def _fetch(client: httpx.Client, url: str, directory: Path, known: dict[str, str]) -> tuple[str, str | None]:
    """One image to disk, asking a busy or failing server once more after a pause.

    A round fetches every image at once, and a CDN that refuses one of a burst serves it a second
    later.
    """
    if url in known and (directory / known[url]).is_file():
        return url, known[url]
    downloaded = None
    for attempt in range(1 + RETRIES):
        try:
            downloaded = _download(client, url)
            break
        except httpx.HTTPError:
            if attempt < RETRIES:
                time.sleep(RETRY_PAUSE)
    if downloaded is None:
        return url, None
    body, content_type = downloaded
    relative = _asset_path(url, content_type)
    target = (directory / relative).resolve()
    if not target.is_relative_to(directory.resolve()):
        return url, None
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(body)
    return url, relative.as_posix()


def store_assets(items: list[ScrapedItem], suffix: str | None, directory: Path, user_agent: str) -> list[str]:
    """Fetch what the pages reference, write their figures, drop what no page uses any more.

    A page is filed under the file the snapshot keeps it in, from the URL the manifest keys it by,
    without the markdown suffix it may have been fetched with, so a twin's images belong to its
    page. Returns the round's warnings.
    """
    index_path = directory / INDEX_FILE
    previous: dict[str, list[dict[str, str]]] = {}
    if index_path.is_file():
        previous = json.loads(index_path.read_text(encoding='utf-8'))
    known = {e['url']: e['path'] for files in previous.values() for e in files if e.get('url')}

    wanted = sorted({ref['url'] for item in items for ref in item.fields.get(ASSET_URLS, [])})
    fetched: dict[str, str] = {}
    failed: list[str] = []
    client = httpx.Client(headers={'User-Agent': user_agent}, follow_redirects=True, timeout=30)
    with client, ThreadPoolExecutor(WORKERS) as pool:
        for url, stored in pool.map(lambda url: _fetch(client, url, directory, known), wanted):
            if stored is None:
                failed.append(url)
            else:
                fetched[url] = stored

    index: dict[str, list[dict[str, str]]] = {}
    for item in items:
        page = strip_suffix(item.url, suffix)
        refs = item.fields.get(ASSET_URLS, [])
        files = [{**ref, 'path': fetched[ref['url']]} for ref in refs if ref['url'] in fetched]
        stem = snapshot_relative_path(page, extension='')
        for number, markup in enumerate(item.fields.get(FIGURES, []), start=1):
            figure = PurePosixPath(ASSETS_DIRNAME, 'figures', stem, f'figure-{number}.svg')
            target = (directory / figure).resolve()
            if not target.is_relative_to(directory.resolve()):
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            if not target.is_file() or target.read_text(encoding='utf-8') != markup:
                target.write_text(markup, encoding='utf-8', newline='\n')
            files.append({'path': figure.as_posix()})
        if files:
            index[(PurePosixPath(PAGES_DIRNAME) / snapshot_relative_path(page)).as_posix()] = files

    used = {entry['path'] for files in index.values() for entry in files}
    root = directory / ASSETS_DIRNAME
    if root.is_dir():
        for path in sorted(root.rglob('*'), reverse=True):
            if path.is_file() and path.relative_to(directory).as_posix() not in used:
                path.unlink()
            elif path.is_dir() and not any(path.iterdir()):
                path.rmdir()

    if index:
        text = json.dumps(index, indent=2, sort_keys=True)
        index_path.write_text(text, encoding='utf-8', newline='\n')
    else:
        index_path.unlink(missing_ok=True)
    return missing_warning(failed)
