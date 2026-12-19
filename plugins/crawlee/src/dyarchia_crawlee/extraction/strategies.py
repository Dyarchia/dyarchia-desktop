"""Extraction strategies applied to a fetched page."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

import trafilatura

from dyarchia_crawlee.assets import ASSET_URLS, FIGURES, asset_refs, inline_figures
from dyarchia_crawlee.extraction import frontmatter
from dyarchia_crawlee.extraction.dom import DomAdapter, read_fields
from dyarchia_crawlee.extraction.markup import (
    absolute_links,
    block_single_line_code,
    clean_if_markup,
    repair_glued_fences,
    restore_line_split_code,
)
from dyarchia_crawlee.models import ExtractionMode, RunSpec, ScrapedItem, utcnow

_FRONT_TITLE = re.compile(r'''^title:\s*["']?(.*?)["']?\s*$''')
_FENCE = re.compile(r'^(`{3,}|~{3,})')


@dataclass(slots=True)
class RawPage:
    """A fetched page normalised away from whichever Crawlee context produced it."""

    url: str
    status_code: int | None = None
    dom: DomAdapter | None = None
    body_text: str | None = None
    depth: int = 0
    label: str | None = None
    extra: dict[str, Any] = field(default_factory=dict)


def main_content(html: str, url: str, images: bool = False) -> str | None:
    """Strip navigation and boilerplate, returning the article body as markdown.

    The markdown is repaired before it is returned. Extraction sometimes closes a paragraph and
    opens the code block after it on the same line, which produces a delimiter no parser can see
    and inverts every fence that follows. That is a defect of this step, so it is corrected here,
    where it is made. Documents fetched as markdown from a publisher never pass through this
    function: those are stored as published, and repairing somebody else's document would break
    the one promise a snapshot makes.

    Code blocks are rebuilt before extraction rather than after, because by the time extraction has
    run the code is already gone: a sample split into one bare `div` per line carries no `pre` and
    no `code` for extraction to recognise, and the lot is dropped as layout. A block of one line is
    then given a second one, because that is the block extraction turns into inline code and glues
    the next fence to.

    With `images`, the pictures of the article stay in it as markdown images where they stood, so
    a profile that keeps its images can show them in place.
    """
    extracted = trafilatura.extract(
        block_single_line_code(restore_line_split_code(absolute_links(html, url))),
        url=url,
        output_format='markdown',
        include_links=True,
        include_tables=True,
        favor_recall=True,
        include_images=images,
    )
    return repair_glued_fences(extracted) if extracted else extracted


def _content_for(mode: ExtractionMode, page: RawPage, images: bool) -> str | None:
    if mode is ExtractionMode.NONE or mode is ExtractionMode.LINKS or mode is ExtractionMode.JSONLD:
        return None

    if page.dom is None:
        if page.body_text is None or mode is ExtractionMode.HTML:
            return page.body_text
        return clean_if_markup(page.body_text)

    if mode is ExtractionMode.HTML:
        return page.dom.html()
    if mode is ExtractionMode.TEXT:
        return page.dom.text()
    return main_content(page.dom.html(), page.url, images) or page.dom.text()


def markdown_title(text: str) -> str | None:
    """Title of a markdown document, used when there is no DOM to ask.

    The publisher's own front matter wins: platform.claude.com opens pages with `title:` and often
    no level-one heading at all. Failing that, the first level-one heading outside code. A fenced
    sample is not the page: the Agent Skills overview embeds a SKILL.md whose `# PDF Processing`
    was taken for the title of the page that shows it.
    """
    block, body = frontmatter.split(text)
    for line in block.splitlines():
        match = _FRONT_TITLE.match(line)
        if match and match.group(1).strip():
            return match.group(1).strip()

    fence: str | None = None
    for line in body.splitlines():
        stripped = line.strip()
        opener = _FENCE.match(stripped)
        if fence is None:
            if opener:
                fence = opener.group(1)
            elif stripped.startswith('# '):
                return stripped[2:].strip() or None
        elif opener and opener.group(1)[0] == fence[0] and len(opener.group(1)) >= len(fence) \
                and not stripped[len(opener.group(1)):].strip():
            fence = None
    return None


def build_item(page: RawPage, spec: RunSpec) -> ScrapedItem:
    """Combine the configured extraction mode and selectors into a single record."""
    fields: dict[str, Any] = {}
    links: list[str] = []
    title: str | None = None

    if page.dom is not None:
        title = page.dom.title()
        if spec.selectors:
            fields.update(read_fields(page.dom, spec.selectors, page.url))
        if spec.extract is ExtractionMode.LINKS:
            links = page.dom.hrefs(page.url, spec.link_selector)
        elif spec.extract is ExtractionMode.JSONLD:
            fields['json_ld'] = page.dom.json_ld()

    fields.update(page.extra)

    content = _content_for(spec.extract, page, spec.assets)
    if title is None and content:
        title = markdown_title(content)
    if spec.assets:
        fields[ASSET_URLS] = asset_refs(page.url, content)
        if figures := inline_figures(page.dom):
            fields[FIGURES] = figures

    return ScrapedItem(
        url=page.url,
        label=page.label,
        depth=page.depth,
        status_code=page.status_code,
        fetched_at=utcnow(),
        title=title,
        content=content,
        fields=fields,
        links=links,
    )
