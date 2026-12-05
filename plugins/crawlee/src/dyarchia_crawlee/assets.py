"""The images and diagrams a page shows, kept beside its markdown when a profile asks for them.

Text extraction keeps what a page says and drops what it draws. A profile with `assets: true` keeps
both: every image the page references, from its HTML or from the image links in its markdown twin,
and every inline SVG large enough to be a figure rather than an icon, which is how a rendered
Mermaid or PlantUML diagram reaches the page. Diagrams written as code in a markdown twin are text
and are already in the page.

Files land under `assets/` in the snapshot directory, mirroring the asset's own URL, and an inline
figure under the path of the page that draws it. `assets.json` maps each page to its files. An
asset already on disk is not fetched again, so a round costs one request per new image, and a file
no page references any more is removed with the round that stopped referencing it.
"""

from __future__ import annotations

import json
import re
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
INDEX_FILE = 'assets.json'
ASSET_URLS = 'assets'
FIGURES = 'figures'
MAX_BYTES = 25 * 1024 * 1024
MIN_FIGURE_CHARS = 2000
WORKERS = 8

_MARKDOWN_IMAGE = re.compile(r'!\[[^\]]*\]\(\s*<?([^)\s>]+)')
_HTML_IMAGE = re.compile(r'''<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)''', re.IGNORECASE)
_UNSAFE = re.compile(r'[^A-Za-z0-9._-]+')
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


def _usable(url: str) -> bool:
    return urlparse(url).scheme in {'http', 'https'}


def asset_urls(page_url: str, dom: DomAdapter | None, content: str | None) -> list[str]:
    """Every image the page references, absolute, once each, in the order the page shows them."""
    found: list[str] = []
    if dom is not None:
        found += dom.attributes('img[src]', 'src')
        found += dom.attributes('img[data-src]', 'data-src')
        srcsets = dom.attributes('picture source[srcset]', 'srcset')
        found += [value.split(',')[0].split()[0] for value in srcsets if value.strip()]
        found += [value for value in dom.attributes('object[data]', 'data') if value.lower().endswith('.svg')]
        found += [value for value in dom.attributes('embed[src]', 'src') if value.lower().endswith('.svg')]
    if content:
        found += _MARKDOWN_IMAGE.findall(content)
        found += _HTML_IMAGE.findall(content)
    absolute = [urljoin(page_url, url.strip()) for url in found if url.strip()]
    return list(dict.fromkeys(url.split('#')[0] for url in absolute if _usable(url)))


def inline_figures(dom: DomAdapter | None) -> list[str]:
    """The inline SVGs that are figures: big enough not to be an icon and outside the chrome."""
    if dom is None:
        return []
    figures: list[str] = []
    for node in BeautifulSoup(dom.html(), 'lxml').select('svg'):
        if node.find_parent('svg') is not None or node.find_parent(_SKIPPED_ANCESTORS) is not None:
            continue
        markup = str(node)
        if len(markup) < MIN_FIGURE_CHARS:
            continue
        if 'xmlns=' not in markup[:200]:
            markup = markup.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"', 1)
        figures.append(markup)
    return figures


def _asset_path(url: str, content_type: str) -> PurePosixPath:
    parsed = urlparse(url)
    parts = [_UNSAFE.sub('-', unquote(part)).strip('-.') or 'file' for part in parsed.path.split('/') if part]
    parts = [_UNSAFE.sub('-', parsed.netloc).strip('-.') or 'unknown-host', *(parts or ['file'])]
    stem = parts[-1]
    if parsed.query:
        stem = f'{stem}-{_UNSAFE.sub("-", parsed.query).strip("-.")[:40]}'
    if not PurePosixPath(stem).suffix:
        stem += _EXTENSIONS.get(content_type, '')
    return PurePosixPath(ASSETS_DIRNAME, *parts[:-1], stem)


def missing_warning(failed: list[str]) -> list[str]:
    """One line for the round's report naming a few of the images that could not be fetched."""
    if not failed:
        return []
    sample = ', '.join(failed[:3])
    return [f'{len(failed)} images could not be fetched and are missing from assets/, such as {sample}.']


def _fetch(client: httpx.Client, url: str, directory: Path, known: dict[str, str]) -> tuple[str, str | None]:
    if url in known and (directory / known[url]).is_file():
        return url, known[url]
    try:
        with client.stream('GET', url) as response:
            content_type = response.headers.get('content-type', '').split(';')[0].strip().lower()
            if response.status_code >= 400 or not content_type.startswith('image/'):
                return url, None
            if int(response.headers.get('content-length') or 0) > MAX_BYTES:
                return url, None
            body = b''
            for chunk in response.iter_bytes():
                body += chunk
                if len(body) > MAX_BYTES:
                    return url, None
    except httpx.HTTPError:
        return url, None
    relative = _asset_path(url, content_type)
    target = (directory / relative).resolve()
    if not target.is_relative_to(directory.resolve()):
        return url, None
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(body)
    return url, relative.as_posix()


def store_assets(items: list[ScrapedItem], suffix: str | None, directory: Path, user_agent: str) -> list[str]:
    """Fetch what the pages reference, write their figures, drop what no page uses any more.

    A page is filed under the URL the manifest keys it by, without the markdown suffix it may have
    been fetched with, so a twin's images belong to its page. Returns the round's warnings.
    """
    index_path = directory / INDEX_FILE
    previous: dict[str, list[dict[str, str]]] = {}
    if index_path.is_file():
        previous = json.loads(index_path.read_text(encoding='utf-8'))
    known = {e['url']: e['path'] for files in previous.values() for e in files if e.get('url')}

    wanted = sorted({url for item in items for url in item.fields.get(ASSET_URLS, [])})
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
        urls = item.fields.get(ASSET_URLS, [])
        files = [{'url': url, 'path': fetched[url]} for url in urls if url in fetched]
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
            index[page] = files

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
