"""Images and diagrams kept beside a page, and a moved site named instead of crawled empty."""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any

import httpx
import pytest

from dyarchia_crawlee import assets, engine
from dyarchia_crawlee.config import Settings
from dyarchia_crawlee.errors import RunAbortedError
from dyarchia_crawlee.extraction.dom import SoupAdapter
from dyarchia_crawlee.models import RunSpec, ScrapedItem
from dyarchia_crawlee.storage.snapshots import take_snapshot

BASE = 'https://site.example/docs/'
FIGURE = '<svg viewBox="0 0 10 10"><text>Request path</text>' + '<rect width="1"/>' * 160 + '</svg>'
ORNAMENT = '<svg viewBox="0 0 10 10">' + '<line x1="0" x2="1"/>' * 120 + '</svg>'
COLLAGE = '<svg viewBox="0 0 10 10"><text>a</text><image href="a.png"/>' + '<rect/>' * 300 + '</svg>'
PNG = b'\x89PNG\r\n\x1a\n' + b'0' * 64


def test_images_are_read_from_the_text_as_a_renderer_reads_them() -> None:
    content = (
        r'![chart](../img/e.png) ![signed](https://cdn.example/x.svg?fit=max\&q=85) '
        '<img src="/lazy.webp?w=1&amp;q=2"> ![again](../img/e.png) ![inline](data:image/png;base64,AA==)'
    )

    found = assets.asset_refs(f'{BASE}page', content)

    assert found == [
        {'ref': '../img/e.png', 'url': 'https://site.example/img/e.png'},
        {'ref': 'https://cdn.example/x.svg?fit=max&q=85', 'url': 'https://cdn.example/x.svg?fit=max&q=85'},
        {'ref': '/lazy.webp?w=1&q=2', 'url': 'https://site.example/lazy.webp?w=1&q=2'},
    ]


def test_a_variant_is_kept_under_the_extension_its_type_says() -> None:
    plain = assets._asset_path(f'{BASE}one.png', 'image/png')
    variant = assets._asset_path(f'{BASE}one.png?w=2560&fm=webp', 'image/webp')

    assert plain.as_posix() == 'assets/site.example/docs/one.png'
    assert variant.suffix == '.webp'
    assert variant.parent == plain.parent
    assert variant != assets._asset_path(f'{BASE}one.png?w=384&fm=webp', 'image/webp')


def test_a_figure_is_a_labelled_svg_outside_the_chrome_kept_in_its_own_case() -> None:
    dom = SoupAdapter.from_html(
        f'<nav>{FIGURE}</nav><main><svg><path d="M0 0"/></svg>{ORNAMENT}{COLLAGE}{FIGURE}</main>'
        f'<button>{FIGURE}</button>'
    )

    figures = assets.inline_figures(dom)

    assert len(figures) == 1
    assert figures[0].startswith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">')


@pytest.fixture
def served(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    asked: list[str] = []

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append(str(request.url))
        if request.url.path.endswith('.png'):
            return httpx.Response(200, headers={'content-type': 'image/png'}, content=PNG)
        return httpx.Response(404)

    real = httpx.Client

    def client(**options: Any) -> httpx.Client:
        return real(transport=httpx.MockTransport(answer), **options)

    monkeypatch.setattr(assets.httpx, 'Client', client)
    return asked


def page(slug: str, *images: str, figures: list[str] | None = None) -> ScrapedItem:
    refs = [{'ref': image, 'url': f'{BASE}{image}'} for image in images]
    fields: dict[str, Any] = {assets.ASSET_URLS: refs}
    if figures:
        fields[assets.FIGURES] = figures
    return ScrapedItem(url=f'{BASE}{slug}', title=slug, content=slug, fields=fields)


def test_a_snapshot_keeps_the_images_its_pages_show(settings: Settings, served: list[str]) -> None:
    spec = RunSpec(name='demo', start_urls=[BASE], snapshot=True, assets=True)

    result = take_snapshot([page('a', 'one.png', 'gone.gif', figures=[FIGURE])], [], spec, settings, 1.0)

    root = result.directory
    assert (root / 'assets' / 'site.example' / 'docs' / 'one.png').read_bytes() == PNG
    assert (root / 'assets' / 'figures' / 'site.example' / 'docs' / 'a' / 'figure-1.svg').is_file()
    index = json.loads((root / 'assets.json').read_text(encoding='utf-8'))
    assert index['pages/site.example/docs/a.md'] == [
        {'ref': 'one.png', 'url': f'{BASE}one.png', 'path': 'assets/site.example/docs/one.png'},
        {'path': 'assets/figures/site.example/docs/a/figure-1.svg'},
    ]
    assert any('1 images could not be fetched' in warning for warning in result.warnings)


def test_an_image_is_fetched_once_and_dropped_when_unused(settings: Settings, served: list[str]) -> None:
    spec = RunSpec(name='demo', start_urls=[BASE], snapshot=True, assets=True)
    take_snapshot([page('a', 'one.png')], [], spec, settings, 1.0)
    served.clear()

    result = take_snapshot([page('a', 'two.png')], [], spec, settings, 1.0)

    assert served == [f'{BASE}two.png']
    assert not (result.directory / 'assets' / 'site.example' / 'docs' / 'one.png').exists()
    assert (result.directory / 'assets' / 'site.example' / 'docs' / 'two.png').is_file()


def test_turning_assets_off_removes_them(settings: Settings, served: list[str]) -> None:
    on = RunSpec(name='demo', start_urls=[BASE], snapshot=True, assets=True)
    take_snapshot([page('a', 'one.png')], [], on, settings, 1.0)

    result = take_snapshot([page('a', 'one.png')], [], on.model_copy(update={'assets': False}), settings, 1.0)

    assert not (result.directory / 'assets').exists()
    assert not (result.directory / 'assets.json').exists()


def test_a_source_that_redirects_to_another_host_stops_the_run(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.host == 'docs.old.example':
            return httpx.Response(301, headers={'location': 'https://docs.new.example/sitemap.xml'})
        return httpx.Response(200, text='<urlset/>')

    real = httpx.AsyncClient
    monkeypatch.setattr(
        engine.httpx, 'AsyncClient', lambda **options: real(transport=httpx.MockTransport(answer), **options)
    )
    spec = RunSpec(name='demo', sitemap_urls=['https://docs.old.example/sitemap.xml'])

    expected = re.escape('replace docs.old.example with docs.new.example in sitemap_urls')
    with pytest.raises(RunAbortedError, match=expected):
        asyncio.run(engine.refuse_moved_sources(spec, settings))
