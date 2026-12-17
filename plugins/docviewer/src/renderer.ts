import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { glyph, highlight, highlightLines, injectStyles, tips, when } from '@dyarchia/sdk'
import type { GlyphName, OpenRequest, PluginContext } from '@dyarchia/sdk'

interface OpenResult {
    canceled?: boolean
    error?: string
    name?: string
    path?: string
    markdown?: boolean
    mtime?: number
    content?: string
}

interface DeleteResult {
    error?: string
}

interface FolderResult {
    canceled?: boolean
    path?: string
}

interface Page {
    name: string
    path: string
    size: number
    mtime: number
}

interface RenameResult {
    error?: string
    path?: string
    name?: string
}

interface WriteResult {
    error?: string
    stale?: boolean
    mtime?: number
}

const STYLES = `
.docviewer {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
}
.docviewer-library-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
}
.docviewer-page {
    display: flex;
    align-items: center;
    gap: var(--dya-space-2);
    min-width: 0;
}
.docviewer-page > .dya-file,
.docviewer-page > .dya-field {
    flex: 1;
}
.docviewer-header {
    display: flex;
    align-items: center;
    gap: var(--dya-space-2);
}
.docviewer-content {
    flex: 1;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    padding: var(--dya-space-5) var(--dya-space-6);
}
.docviewer-content--empty {
    padding: var(--dya-space-4);
}
.docviewer-editor {
    height: 100%;
}
`

/*
 * The panel's mark, one of a set in black and white and nothing else, each a thing of Sparta:
 * a stele, the Great Rhetra, the written law of Lycurgus.
 * Solid shapes rather than hairlines, so it reads as a key at 18px.
 */
const DOCS_ICON =
    '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" style="fill:none;stroke:var(--dya-text)"><path d="M12 6.5C10 5 6.5 4.5 3 5v14c3.5-.5 7 0 9 1.5 2-1.5 5.5-2 9-1.5V5c-3.5-.5-7 0-9 1.5Z"/><path d="M12 6.5v14"/></svg>'

const PENCIL_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>'

/*
 * A page is read until the pencil is on, and then it is written. Reading is markdown rendered or,
 * for anything else, the file as it is; the editor is the source, so a key that only showed the
 * source was a third way of looking at one file, and three looks plus save, reveal, delete and
 * pages was seven keys for a page.
 */
const UNTITLED = /^Untitled( \d+)?\.md$/

type Mode = 'rendered' | 'source' | 'edit'

/*
 * The grammar to colour a file with is its extension, which is the only thing the reader knows
 * about a file it was handed. A fenced block in markdown says its own language instead.
 */
function languageOf(name: string): string {
    const dot = name.lastIndexOf('.')
    return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

/*
 * The kinds of file this panel answers for. It renders markdown and shows everything else as
 * source, which is worth having for any of these; a format it would only mangle is not listed.
 */
const OPENS = [
    '.md', '.txt', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.js', '.mjs', '.jsx', '.ts',
    '.tsx', '.css', '.html', '.xml', '.csv', '.log', '.ps1', '.sh', '.sql', '.py', '.cls',
    '.trigger', '.apex'
]

function samePath(a: string, b: string): boolean {
    return a.replaceAll('\\', '/').toLowerCase() === b.replaceAll('\\', '/').toLowerCase()
}

interface Reader {
    held(): string | null
    busy(): boolean
    accept(request: OpenRequest): Promise<void>
}

export function activate(ctx: PluginContext): void {
    const readers = new Map<string, Reader>()
    const waiting = new Map<string, OpenRequest>()
    const fresh = new Set<string>()
    const galleries = new Set<() => void>()

    function route(request: OpenRequest): string | null {
        let idle: string | null = null
        for (const [id, reader] of readers) {
            const held = reader.held()
            if (held && samePath(held, request.path)) return id
            if (!held && !reader.busy() && idle === null) idle = id
        }
        return idle
    }

    ctx.registerOpener({ panelId: 'docviewer', extensions: OPENS, route }, async (request) => {
        const key = request.instanceId ?? ''
        const reader = readers.get(key) ?? (request.instanceId ? undefined : [...readers.values()].at(-1))
        if (reader) {
            await reader.accept(request)
            return
        }
        waiting.set(key, request)
    })

    ctx.registerCommand({
        id: 'new-page',
        title: 'New page',
        icon: glyph('new-file'),
        run: async () => {
            const result = (await ctx.invoke('create')) as OpenResult
            if (!result.path) return
            fresh.add(result.path)
            await ctx.shell.open({ path: result.path })
        }
    })

    ctx.registerSearch(async (query) => {
        const found = (await ctx.invoke('find', query)) as { path: string; name: string; line?: number; text?: string }[]
        return found.map((page) => ({
            id: `${page.path}:${page.line ?? 0}`,
            title: page.name,
            detail: page.text,
            run: async () => {
                await ctx.shell.open({ path: page.path, line: page.line })
            }
        }))
    })

    ctx.registerCommand({
        id: 'folder',
        title: 'Docs folder',
        icon: glyph('folder'),
        run: async () => {
            const picked = (await ctx.invoke('chooseFolder')) as FolderResult
            if (picked.path) for (const repaint of galleries) repaint()
        }
    })

    ctx.registerCommand({
        id: 'open',
        title: 'Open file',
        icon: glyph('folder'),
        run: async () => {
            const result = (await ctx.invoke('open')) as OpenResult
            if (result.path) await ctx.shell.open({ path: result.path })
        }
    })

    ctx.registerPanel(
        {
            id: 'docviewer',
            title: 'Docs',
            icon: DOCS_ICON,
            duplicable: true
        },
        (container, handle) => {
            injectStyles(ctx.pluginId, STYLES)

            const root = document.createElement('div')
            root.className = 'docviewer'
            root.tabIndex = -1
            const tipHolder = document.createElement('div')
            const withTip = tips(tipHolder)

            /*
             * The file's name is the tab's title, and what can be done to it sits in the tab row
             * as one strip: edit, save while there is something to save, delete, and the pages,
             * which puts this tab back on its gallery. Save appearing is what says a change is
             * unsaved. Closing the tab is the dock's key and only the dock's.
             */
            const header = document.createElement('div')
            header.className = 'docviewer-header'
            const strip = document.createElement('div')
            strip.className = 'dya-join'

            /*
             * A save that fails says so beside the control that failed, and leaves the document
             * where it is. Putting it in the body would replace what somebody has been typing
             * with the reason they cannot keep it, which is the worst moment to lose it.
             */
            const problem = document.createElement('span')
            problem.className = 'dya-text--danger'
            problem.hidden = true

            const save = document.createElement('button')
            save.type = 'button'

            header.append(problem, strip)
            header.hidden = true

            /*
             * With no page open the tab row says where the pages live: the folder's name, on a key
             * that shows it in the file manager. A page made here that nobody could find again was
             * the reason. Choosing another folder is rare and is the palette's Docs folder.
             */
            const place = document.createElement('div')
            place.className = 'dya-toolbar'
            const folderKey = document.createElement('button')
            folderKey.type = 'button'
            folderKey.className = 'dya-button'
            const folderName = document.createElement('span')
            folderName.className = 'dya-mono'
            folderKey.innerHTML = glyph('folder')
            folderKey.append(folderName)
            let folderPath = ''

            const content = document.createElement('div')
            handle.toolbar.append(header, place)
            root.append(content, tipHolder)
            container.appendChild(root)

            let busy = false
            let diagram = 0
            let current: OpenResult | null = null
            let mode: Mode = 'rendered'
            let target: number | null = null
            let dirty = false
            let overwrite = false
            let saved = ''

            function say(message?: string): void {
                problem.textContent = message ?? ''
                problem.hidden = !message
            }

            /*
             * A file that changed underneath is not saved over. The refusal turns the control
             * into `Overwrite`, so losing somebody else's work takes a second deliberate click
             * and never happens because a button was where a button used to be.
             */
            async function saveNow(): Promise<void> {
                if (!current?.path || !dirty || busy) return
                busy = true
                say()
                try {
                    const result = (await ctx.invoke('write', {
                        path: current.path,
                        content: current.content ?? '',
                        mtime: current.mtime,
                        force: overwrite
                    })) as WriteResult
                    if (result.stale) {
                        overwrite = true
                        syncModes()
                        return
                    }
                    if (result.error) {
                        say(result.error)
                        return
                    }
                    current.mtime = result.mtime
                    saved = current.content ?? ''
                    markDirty(false)
                    await nameFromHeading()
                } catch {
                    say('Cannot save')
                } finally {
                    busy = false
                }
            }

            /*
             * A page made from New page is called Untitled until it says what it is: the first save
             * that finds a heading on its first line names the file after it, less the characters a
             * file name cannot hold. A name already taken leaves it as it was.
             */
            async function nameFromHeading(): Promise<void> {
                if (!current?.path || !UNTITLED.test(current.name ?? '')) return
                const line = (current.content ?? '').trimStart().split(/\r?\n/, 1)[0]
                const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/)?.[1]?.replace(/[<>:"/\\|?*]/g, '').trim()
                if (!heading) return
                const result = (await ctx.invoke('rename', { path: current.path, name: heading })) as RenameResult
                if (result.error || !result.path || !result.name) return
                current.path = result.path
                current.name = result.name
                handle.setTitle(result.name)
            }

            save.onclick = () => void saveNow()

            const readMode = (): Mode => (current?.markdown ? 'rendered' : 'source')
            const editKey = document.createElement('button')
            editKey.type = 'button'
            editKey.innerHTML = PENCIL_ICON
            editKey.setAttribute('aria-label', 'Edit')
            editKey.onclick = () => setMode(mode === 'edit' ? readMode() : 'edit')

            /*
             * What is open closes with its X or with Escape, back to the pages. A page made here
             * and closed before a word was written leaves nothing behind: an empty Untitled file
             * nobody asked to keep is litter in the person's folder.
             */
            const closeKey = document.createElement('button')
            closeKey.type = 'button'
            closeKey.className = 'dya-key'
            closeKey.innerHTML = glyph('close')
            closeKey.setAttribute('aria-label', 'Close')
            closeKey.onclick = () => void closePage()
            let born: string | null = null

            async function closePage(): Promise<void> {
                if (busy || !current || !leave()) return
                const litter = born !== null && current.path === born && (current.content ?? '') === '' && saved === ''
                const path = current.path
                showEmpty()
                if (litter && path) {
                    await ctx.invoke('delete', path).catch(() => undefined)
                    await refresh()
                }
            }

            const deleteKey = document.createElement('button')
            deleteKey.type = 'button'
            deleteKey.className = 'dya-key dya-key--danger'
            deleteKey.innerHTML = glyph('delete')
            deleteKey.setAttribute('aria-label', 'Delete')
            deleteKey.onclick = () => {
                if (!busy && current?.path && current.name) {
                    void deletePage({ name: current.name, path: current.path, size: 0, mtime: 0 })
                }
            }

            /*
             * A strip is drawn from what applies, never from hidden members: a hidden key is
             * still the first or last child, and the corners of the strip would be cut wrong.
             * The refusal to overwrite is a state and its answer, so it stands before the strip.
             */
            function syncModes(): void {
                const editing = mode === 'edit'
                editKey.className = editing ? 'dya-key dya-key--active' : 'dya-key'
                editKey.setAttribute('aria-pressed', String(editing))
                const shown: HTMLElement[] = [editKey]
                paintSave()
                if (dirty && !overwrite) shown.push(save)
                strip.replaceChildren(...shown, deleteKey, closeKey)
                place.hidden = current !== null
                if (overwrite) header.insertBefore(save, strip)
                else if (save.parentElement === header) save.remove()
            }

            let saveShows: boolean | null = null

            function paintSave(): void {
                if (saveShows === overwrite) return
                saveShows = overwrite
                if (overwrite) {
                    save.className = 'dya-button dya-button--resolve'
                    save.setAttribute('aria-label', 'Overwrite')
                    const state = document.createElement('span')
                    state.className = 'dya-button__state'
                    state.textContent = 'Changed on disk'
                    const answer = document.createElement('span')
                    answer.className = 'dya-button__answer'
                    answer.textContent = 'Overwrite'
                    save.replaceChildren(state, answer)
                    return
                }
                save.className = 'dya-key'
                save.innerHTML = glyph('save')
                save.setAttribute('aria-label', 'Save')
            }

            function setMode(next: Mode): void {
                if (mode === next) return
                mode = next
                syncModes()
                void renderCurrent()
            }

            function markDirty(next: boolean): void {
                if (dirty === next) return
                dirty = next
                if (!next) overwrite = false
                syncModes()
            }

            /*
             * A panel with no page open shows the pages, as a gallery from the top left: a new
             * page and a file from elsewhere first, then every page, newest first, each opened by
             * a click. One tile in the middle of the pane was an island that told the reader
             * nothing about what was already written.
             */
            let gallery: HTMLElement | null = null
            let galleryNote: string | undefined

            function tile(className: string, icon: string, name: string, act: () => void): HTMLButtonElement {
                const card = document.createElement('button')
                card.type = 'button'
                card.className = className
                card.innerHTML = `<span class="dya-tile__icon">${icon}</span>`
                const label = document.createElement('span')
                label.className = 'dya-tile__name'
                label.textContent = name
                card.append(label)
                card.onclick = act
                return card
            }

            function paintGallery(): void {
                if (!gallery) return
                const cards: HTMLElement[] = []
                if (galleryNote) {
                    const line = document.createElement('span')
                    line.className = 'dya-empty dya-text--danger'
                    line.textContent = galleryNote
                    cards.push(line)
                }
                cards.push(
                    tile('dya-tile dya-tile--new', glyph('add'), 'New page', () => openLibrary()),
                    tile('dya-tile', glyph('folder'), 'Browse', () => void browse())
                )
                for (const page of pages) {
                    const card = document.createElement('button')
                    card.type = 'button'
                    card.className = 'dya-tile dya-tile--dense'
                    const head = document.createElement('div')
                    head.className = 'dya-tile__head'
                    const name = document.createElement('span')
                    name.className = 'dya-tile__name'
                    name.textContent = page.name
                    head.append(name)
                    const facts = document.createElement('span')
                    facts.className = 'dya-meta'
                    facts.textContent = page.size > 0 ? `${when(page.mtime)} - ${size(page.size)}` : when(page.mtime)
                    card.append(head, facts)
                    card.onclick = () => void openPage(page.path)
                    cards.push(card)
                }
                gallery.replaceChildren(...cards)
            }

            function showEmpty(message?: string): void {
                current = null
                handle.setTitle(null)
                header.hidden = true
                saved = ''
                overwrite = false
                dirty = false
                say()
                syncModes()
                content.className = 'dya-text docviewer-content docviewer-content--empty'
                gallery = document.createElement('div')
                gallery.className = 'dya-grid'
                galleryNote = message
                content.replaceChildren(gallery)
                paintGallery()
                void refresh()
            }

            function barKey(icon: GlyphName, label: string, act: () => void): HTMLButtonElement {
                const button = document.createElement('button')
                button.type = 'button'
                button.className = 'dya-key'
                button.innerHTML = glyph(icon)
                withTip(button, label)
                button.setAttribute('aria-label', label)
                button.onclick = (event) => {
                    event.stopPropagation()
                    act()
                }
                return button
            }

            /*
             * The pages: every file in the data home's docs folder, in a sheet over the panel.
             * It is the whole of what can be done to a page. The one field finds a page as it is
             * typed and makes one of that name on Enter when none matches, a row opens on a click,
             * and the row under the pointer or the focus shows its rename and its delete. A file
             * kept anywhere else is the gallery's Browse. The sheet covers, so it is modal: a
             * scrim, the rest inert, Escape out.
             */
            const scrim = document.createElement('div')
            scrim.className = 'dya-scrim'
            scrim.hidden = true

            const library = document.createElement('aside')
            library.className = 'dya-sheet dya-sheet--modal dya-pane docviewer-library'
            library.setAttribute('role', 'dialog')
            library.setAttribute('aria-modal', 'true')
            library.setAttribute('aria-label', 'Pages')
            library.hidden = true

            const find = document.createElement('input')
            find.className = 'dya-field'
            find.placeholder = 'Find or name'
            find.setAttribute('aria-label', 'Find or name a page')
            find.spellcheck = false

            const naming = document.createElement('div')
            naming.className = 'dya-join'
            naming.append(find, barKey('new-file', 'New', () => void makePage()))
            const libraryEnd = document.createElement('div')
            libraryEnd.className = 'dya-sheet__end'
            libraryEnd.append(barKey('close', 'Close', closeLibrary))
            const libraryHead = document.createElement('div')
            libraryHead.className = 'dya-sheet__head'
            libraryHead.append(naming, libraryEnd)

            const complaint = document.createElement('span')
            complaint.className = 'dya-problem'
            complaint.hidden = true

            const list = document.createElement('div')
            list.className = 'docviewer-library-list'

            library.append(libraryHead, complaint, list)

            let pages: Page[] = []
            let opener: HTMLElement | null = null

            function complain(message?: string): void {
                complaint.textContent = message ?? ''
                complaint.hidden = !message
            }

            function size(bytes: number): string {
                if (bytes < 1024) return `${bytes} B`
                if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
                return `${(bytes / 1024 / 1024).toFixed(1)} MB`
            }

            function draw(): void {
                const wanted = find.value.trim().toLowerCase()
                const shown = pages.filter((page) => page.name.toLowerCase().includes(wanted))
                if (shown.length === 0) {
                    if (pages.length === 0 && !wanted) {
                        list.replaceChildren()
                        return
                    }
                    const none = document.createElement('div')
                    none.className = 'dya-empty'
                    const word = document.createElement('span')
                    word.textContent = 'No match'
                    none.append(word)
                    list.replaceChildren(none)
                    return
                }
                const files = document.createElement('ul')
                files.className = 'dya-files'
                for (const page of shown) {
                    const item = document.createElement('li')
                    item.className = 'dya-reveals docviewer-page'
                    const row = document.createElement('button')
                    row.type = 'button'
                    row.className = 'dya-file'
                    row.setAttribute('aria-current', String(current?.path === page.path))
                    row.innerHTML = glyph('file')
                    const name = document.createElement('span')
                    name.className = 'dya-file__name'
                    name.textContent = page.name
                    const facts = document.createElement('span')
                    facts.className = 'dya-meta'
                    facts.textContent = when(page.mtime)
                    row.append(name, facts)
                    row.onclick = () => void openPage(page.path)
                    const keys = document.createElement('span')
                    keys.className = 'dya-join dya-reveal'
                    keys.append(
                        barKey('rename', 'Rename', () => renameRow(page, row)),
                        barKey('delete', 'Delete', () => void deletePage(page))
                    )
                    item.append(row, keys)
                    files.append(item)
                }
                list.replaceChildren(files)
            }

            async function paintFolder(): Promise<void> {
                const where = (await ctx.invoke('folder')) as { path: string }
                folderPath = where.path
                folderName.textContent = where.path.split(/[\\/]/).filter(Boolean).at(-1) ?? where.path
                place.replaceChildren(folderKey)
            }

            folderKey.onclick = () => void ctx.shell.reveal(folderPath)
            const repaint = (): void => void refresh()
            galleries.add(repaint)

            async function refresh(): Promise<void> {
                void paintFolder().catch(() => undefined)
                try {
                    pages = (await ctx.invoke('list')) as Page[]
                } catch {
                    pages = []
                    complain('Cannot list pages')
                }
                draw()
                if (!current) paintGallery()
            }

            function openLibrary(): void {
                if (!library.hidden) return
                opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
                header.inert = true
                content.inert = true
                scrim.hidden = false
                library.hidden = false
                find.value = ''
                complain()
                void refresh()
                find.focus()
            }

            function closeLibrary(): void {
                if (library.hidden) return
                library.hidden = true
                scrim.hidden = true
                header.inert = false
                content.inert = false
                opener?.focus()
                opener = null
            }

            /*
             * Leaving a page with unsaved changes is the one thing here that loses work without
             * a trace, so it alone asks.
             */
            function leave(): boolean {
                return !dirty || window.confirm(`Discard changes to ${current?.name}?`)
            }

            async function shift(load: () => Promise<OpenResult>, start?: Mode): Promise<void> {
                if (busy || !leave()) return
                busy = true
                complain()
                try {
                    const result = await load()
                    if (result.canceled) return
                    if (result.error) {
                        complain(result.error)
                        return
                    }
                    closeLibrary()
                    await present(result, undefined, start)
                } catch {
                    complain('Cannot open')
                } finally {
                    busy = false
                }
            }

            function openPage(path: string): Promise<void> {
                return shift(() => ctx.invoke('read', path) as Promise<OpenResult>)
            }

            function browse(): Promise<void> {
                return shift(() => ctx.invoke('open') as Promise<OpenResult>)
            }

            async function makePage(): Promise<void> {
                const wanted = find.value.trim()
                if (!wanted) {
                    find.focus()
                    return
                }
                await shift(() => ctx.invoke('create', wanted) as Promise<OpenResult>, 'edit')
            }

            find.oninput = () => {
                complain()
                draw()
            }

            find.onkeydown = (event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                const wanted = find.value.trim()
                const match = pages.find((page) => page.name === wanted || page.name === `${wanted}.md`)
                void (match ? openPage(match.path) : makePage())
            }

            /*
             * A rename is the row turned into a field. Enter or clicking away keeps the new name,
             * Escape keeps the old one.
             */
            function renameRow(page: Page, row: HTMLElement): void {
                const field = document.createElement('input')
                field.className = 'dya-field'
                field.value = page.name
                field.spellcheck = false
                field.setAttribute('aria-label', `Rename ${page.name}`)
                field.onclick = (event) => event.stopPropagation()
                let settled = false

                const commit = async (): Promise<void> => {
                    if (settled) return
                    settled = true
                    const next = field.value.trim()
                    if (!next || next === page.name) {
                        draw()
                        return
                    }
                    const result = (await ctx.invoke('rename', {
                        path: page.path,
                        name: next
                    })) as RenameResult
                    if (result.error) {
                        complain(result.error)
                        draw()
                        return
                    }
                    if (current?.path === page.path && result.path && result.name) {
                        current.path = result.path
                        current.name = result.name
                        current.markdown = result.name.toLowerCase().endsWith('.md')
                        handle.setTitle(result.name)
                        if (!current.markdown && mode === 'rendered') mode = 'source'
                        syncModes()
                        void renderCurrent()
                    }
                    complain()
                    await refresh()
                }

                field.onkeydown = (event) => {
                    if (event.key === 'Enter') {
                        event.preventDefault()
                        void commit()
                    } else if (event.key === 'Escape') {
                        event.preventDefault()
                        event.stopPropagation()
                        settled = true
                        draw()
                    }
                }
                field.onblur = () => void commit()

                row.replaceWith(field)
                field.focus()
                const dot = page.name.lastIndexOf('.')
                field.setSelectionRange(0, dot > 0 ? dot : page.name.length)
            }

            async function deletePage(page: Page): Promise<void> {
                if (!window.confirm(`Delete ${page.name}?`)) return
                complain()
                try {
                    const result = (await ctx.invoke('delete', page.path)) as DeleteResult
                    if (result.error) {
                        complain(result.error)
                        return
                    }
                    if (current?.path === page.path) showEmpty()
                } catch {
                    complain('Cannot delete')
                }
                await refresh()
            }

            scrim.onclick = closeLibrary
            root.addEventListener('keydown', (event) => {
                if (event.key !== 'Escape' || event.defaultPrevented) return
                event.preventDefault()
                if (!library.hidden) closeLibrary()
                else if (event.target instanceof HTMLElement && event.target.matches('textarea, input')) root.focus({ preventScroll: true })
                else void closePage()
            })

            /*
             * Every fenced block in a rendered document, coloured by the language it declares.
             * The classes come from kanon, which has carried six measured syntax hues and the
             * six classes that use them all along; nothing here invents a colour.
             */
            function colourBlocks(host: HTMLElement): void {
                for (const code of host.querySelectorAll('pre > code')) {
                    const declared = [...code.classList]
                        .find((name) => name.startsWith('language-'))
                        ?.slice('language-'.length)
                    if (declared === 'mermaid') continue
                    code.parentElement?.classList.add('dya-code')
                    code.innerHTML = highlight(code.textContent ?? '', declared ?? '')
                }
            }

            function sourceLines(): HTMLPreElement {
                const pre = document.createElement('pre')
                pre.className = 'dya-code'
                /*
                 * One element per line, so a line can be pointed at. A plugin that found a
                 * passage knows which line it was on, and scrolling the reader to the top of
                 * a nine-hundred-line page is not showing it to anybody.
                 */
                const language = languageOf(current?.name ?? '')
                const lines = highlightLines(current?.content ?? '', language)
                for (const [index, line] of lines.entries()) {
                    const row = document.createElement('span')
                    row.className = 'dya-code__line'
                    row.dataset.line = String(index + 1)
                    if (index + 1 === target) row.classList.add('dya-code__line--at')
                    row.innerHTML = line
                    pre.append(row)
                }
                return pre
            }

            function editor(): HTMLElement {
                const language = languageOf(current?.name ?? '')
                const frame = document.createElement('div')
                frame.className = 'dya-editor docviewer-editor'
                const behind = document.createElement('pre')
                behind.className = 'dya-code'
                const field = document.createElement('textarea')
                field.value = current?.content ?? ''
                field.setAttribute('aria-label', `Editing ${current?.name ?? 'document'}`)

                const repaint = (): void => {
                    /*
                     * A trailing newline collapses in a pre and the backdrop comes up one line
                     * short, which slides every glyph out of register from that point on.
                     */
                    behind.innerHTML = highlight(`${field.value}\n`, language)
                    field.style.height = `${Math.max(behind.scrollHeight, frame.clientHeight)}px`
                }

                field.oninput = () => {
                    current = { ...current, content: field.value }
                    repaint()
                    markDirty(field.value !== saved)
                }
                field.onkeydown = (event) => {
                    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return
                    event.preventDefault()
                    void saveNow()
                }

                frame.append(behind, field)
                /*
                 * The height of the backdrop is not known until the frame is in the document, so
                 * the first paint happens once it is, and again whenever the panel is resized.
                 */
                queueMicrotask(() => {
                    repaint()
                    field.focus()
                })
                new ResizeObserver(repaint).observe(frame)
                return frame
            }

            function prose(source: string): HTMLElement {
                const article = document.createElement('article')
                article.className = 'dya-prose'
                const tokens = marked.lexer(source)
                let line = 1
                for (const token of tokens) {
                    const html = marked.parser(Object.assign([token], { links: tokens.links }))
                    const part = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true })
                    for (const image of part.querySelectorAll('img')) {
                        const src = image.getAttribute('src') ?? ''
                        if (src && !/^(https?:|data:)/i.test(src)) {
                            image.dataset.path = src
                            image.removeAttribute('src')
                        }
                    }
                    const first = part.firstElementChild
                    if (first instanceof HTMLElement) first.dataset.sourceLine = String(line)
                    article.append(part)
                    line += token.raw.split('\n').length - 1
                }
                for (const table of article.querySelectorAll('table')) {
                    table.className = 'dya-table'
                }
                for (const row of article.querySelectorAll('tbody tr')) {
                    row.className = 'dya-row'
                    row.firstElementChild?.classList.add('dya-table__subject')
                }
                colourBlocks(article)
                return article
            }

            function reveal(): void {
                if (target === null) return
                if (mode === 'source') {
                    content.querySelector('.dya-code__line--at')?.scrollIntoView({ block: 'center' })
                    return
                }
                let nearest: HTMLElement | null = null
                for (const block of content.querySelectorAll<HTMLElement>('.dya-prose > [data-source-line]')) {
                    if (Number(block.dataset.sourceLine) > target) break
                    nearest = block
                }
                nearest?.scrollIntoView({ block: 'start' })
            }

            /*
             * An image the page names by a path, relative to its folder or absolute, is read by the
             * main module and set as a data URL; one named by a web address loads as it is, unless
             * an index above the file keeps a copy of it, which is shown instead, so a page kept
             * from the web shows its pictures as they were and offline. A figure the index keeps
             * that the page never names, a diagram it drew inline, follows the text.
             */
            async function loadImages(article: HTMLElement, from: string | undefined): Promise<void> {
                if (!from) return
                const kept = (await ctx.invoke('assets', { from })) as { ref?: string; path: string }[]
                if (!article.isConnected) return
                const copies = new Map<string, string>()
                for (const { ref, path } of kept) {
                    if (ref) copies.set(ref, path).set(encodeURI(ref), path)
                }
                for (const image of article.querySelectorAll<HTMLImageElement>('img')) {
                    const copy = copies.get(image.dataset.path ?? image.getAttribute('src') ?? '')
                    if (!copy) continue
                    image.dataset.path = copy
                    image.removeAttribute('src')
                }
                const figures = kept.filter((entry) => !entry.ref)
                if (figures.length > 0) {
                    const heading = document.createElement('h2')
                    heading.textContent = figures.length === 1 ? 'Figure' : 'Figures'
                    article.append(
                        heading,
                        ...figures.map(({ path }) => {
                            const figure = document.createElement('div')
                            figure.className = 'dya-prose__figure'
                            const image = document.createElement('img')
                            image.alt = ''
                            image.dataset.path = path
                            figure.append(image)
                            return figure
                        })
                    )
                }
                for (const image of article.querySelectorAll<HTMLImageElement>('img[data-path]')) {
                    void ctx.invoke('image', { from, src: image.dataset.path }).then((url) => {
                        if (typeof url === 'string' && image.isConnected) image.src = url
                    })
                }
            }

            async function renderCurrent(): Promise<void> {
                if (!current) return
                content.className = 'dya-text docviewer-content'
                if (mode === 'edit') {
                    content.replaceChildren(editor())
                    return
                }
                if (current.markdown && mode === 'rendered') {
                    const article = prose(current.content ?? '')
                    content.replaceChildren(article)
                    void loadImages(article, current.path)
                    await renderDiagrams(article)
                } else {
                    content.replaceChildren(sourceLines())
                }
                content.scrollTop = 0
                reveal()
            }

            async function present(result: OpenResult, line?: number, start?: Mode): Promise<void> {
                current = result
                born = start === 'edit' && (result.content ?? '') === '' ? (result.path ?? null) : null
                target = line ?? null
                mode = start ?? (result.markdown ? 'rendered' : 'source')
                handle.setTitle(result.name ?? null)
                header.hidden = false
                saved = result.content ?? ''
                dirty = false
                overwrite = false
                say()
                syncModes()
                await renderCurrent()
            }

            /*
             * A drawn diagram keeps its source, so a change of theme draws it again in the new
             * theme's tokens where it stands, without rendering the page or losing its scroll.
             */
            const diagrams = new WeakMap<HTMLElement, string>()

            async function renderDiagrams(host: HTMLElement): Promise<void> {
                const targets: [HTMLElement, string][] = []
                for (const block of host.querySelectorAll('pre > code.language-mermaid')) {
                    if (block.parentElement) targets.push([block.parentElement, block.textContent ?? ''])
                }
                for (const figure of host.querySelectorAll<HTMLElement>('.dya-prose__figure')) {
                    const source = diagrams.get(figure)
                    if (source !== undefined) targets.push([figure, source])
                }
                if (targets.length === 0) return
                const { default: mermaid } = await import('mermaid')
                mermaid.initialize({
                    startOnLoad: false,
                    securityLevel: 'strict',
                    theme: 'base',
                    fontFamily: ctx.token('font-mono'),
                    themeVariables: {
                        background: ctx.token('panel'),
                        mainBkg: ctx.token('panel'),
                        primaryColor: ctx.token('panel'),
                        primaryTextColor: ctx.token('text'),
                        primaryBorderColor: ctx.token('border-strong'),
                        secondaryColor: ctx.token('field'),
                        tertiaryColor: ctx.token('field'),
                        nodeBorder: ctx.token('border-strong'),
                        clusterBkg: ctx.token('field'),
                        clusterBorder: ctx.token('border'),
                        edgeLabelBackground: ctx.token('panel'),
                        lineColor: ctx.token('text-muted'),
                        textColor: ctx.token('text'),
                        titleColor: ctx.token('text'),
                        fontSize: '11px'
                    }
                })
                for (const [element, source] of targets) {
                    try {
                        const { svg } = await mermaid.render(`dya-mermaid-${diagram++}`, source)
                        const figure = document.createElement('div')
                        figure.className = 'dya-prose__figure'
                        if (element.dataset.sourceLine) figure.dataset.sourceLine = element.dataset.sourceLine
                        figure.innerHTML = svg
                        diagrams.set(figure, source)
                        element.replaceWith(figure)
                    } catch {
                        continue
                    }
                }
            }

            root.append(scrim, library)
            showEmpty()

            async function accept(request: OpenRequest): Promise<void> {
                const again = current?.path !== undefined && samePath(current.path, request.path)
                const start = fresh.delete(request.path) ? 'edit' : again && mode === 'edit' ? 'edit' : undefined
                if (again && (dirty || mode === 'edit')) {
                    target = request.line ?? null
                    if (mode !== 'edit') reveal()
                    return
                }
                if (busy || (!again && !leave())) return
                closeLibrary()
                busy = true
                try {
                    const result = (await ctx.invoke('read', request.path)) as OpenResult
                    if (result.error) {
                        showEmpty(result.error)
                        return
                    }
                    await present(result, request.line, start ?? (again ? mode : undefined))
                } catch {
                    showEmpty('Cannot open')
                } finally {
                    busy = false
                }
            }

            const reader: Reader = {
                held: () => current?.path ?? null,
                busy: () => busy,
                accept
            }
            readers.set(handle.instanceId, reader)
            const key = waiting.has(handle.instanceId) ? handle.instanceId : ''
            const pending = waiting.get(key)
            waiting.delete(key)
            if (pending) void accept(pending)

            const offTheme = ctx.theme.on(() => {
                if (current?.markdown && mode === 'rendered') void renderDiagrams(content)
            })

            return () => {
                offTheme()
                if (readers.get(handle.instanceId) === reader) readers.delete(handle.instanceId)
                galleries.delete(repaint)
                container.replaceChildren()
            }
        }
    )
}
