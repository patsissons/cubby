# Architecture

One repo deploys to one PocketHost (PocketBase) instance and hosts many tiny
static apps. This page covers how each piece works and shows a usage example
for every public foundation method.

## Routing (almost none)

PocketBase serves `pb_public/` statically. `/<name>/` resolves to
`pb_public/<name>/index.html` natively; zero hook code. Missing paths fall
back to the root `index.html` (the discovery site), which means:

**Apps must use hash routing (`#/page`) for internal navigation.** A deep
link like `/myapp/settings` does not reach your app; `/myapp/#/settings`
does. The `_template` app ships a minimal hash router. The one exception is
a declared permalink route (next section).

Reserved top-level names (see `cubby.config.json` reservedNames): `api`, `_`,
`js`, `_template`, `index.html`, `sites.json`, `llms.txt`,
`cubby.config.json`. The `/_cubby/*` route prefix is used by server hooks.

App-specific server hooks live at `pb_hooks/apps/<name>/*.pb.js` and are
loaded at boot by the platform shim `pb_hooks/apps.pb.js` (PocketBase itself
only auto-loads top-level hook files). App hook routes are namespaced
`/_cubby/apps/<name>/...`; see docs/new-app.md for the rules.

### Permalinks: the one exception

Messaging-app crawlers do not execute JS, so a shareable page that should
unfurl (OpenGraph title/description/image) cannot be client-rendered. An app
opts into server-rendered permalinks by declaring, in its `cubby.json`:

```json
"permalink": {
  "collection": "hang_events",
  "param": "slug",
  "filter": "published = true",
  "title": "{title}",
  "description": "{body}",
  "image": "og_image",
  "imageThumb": "1200x630",
  "home": "featured"
}
```

`pb_hooks/permalinks.pb.js` then registers `GET /<app>/{slug}`: the segment
is matched against the record field `param` (default `slug`, ANDed with the
optional `filter`), and the app's own `index.html` is served with `<title>`,
`og:title`, `og:description`, `og:url`, `og:image`, and the meta description
rewritten from the record (`{field}` templates; title and description are
markdown-stripped, description clamped to ~150 chars, everything escaped).
`image` names a file field on the record; without one the app's static
`og:image` stands. The file URL carries a `v=<hash>` stamp keyed to the
record's `updated` timestamp so re-uploads break through crawler and CDN
caches. The client app hydrates from `location.pathname` as usual.

The optional `home` names a slug whose OG data also serves the app root:
with it declared, `GET /<app>/` goes through the same handler pinned to that
slug, so the bare app URL unfurls with real content (point it at a featured
or default share). The root never 404s — when the home record does not exist
yet, the untouched shell with its static OG block is served — and `og:url`
stays the canonical `/<app>/`.

Rules of the road:

- Slugs are `^[a-z0-9][a-z0-9-]*$` — dot-bearing segments (`style.css`,
  `llms.txt`) fall through to real static files, so constrain the
  collection's slug field to that pattern and never ship extensionless
  top-level files in a permalink app.
- Missing/filtered-out records serve the shell with HTTP 404 and no caching:
  crawlers get no unfurl, humans get the app's own not-found UI.
- The shell gets `<base href="/<app>/">` injected so its relative asset URLs
  resolve; internal links in a permalink app must therefore be absolute
  (`/myapp/#/edit/x`, never a bare `#/edit/x` or `page.html`).
- Routes are registered at boot from committed manifests: declaring a
  permalink in a new app needs a server restart (PocketHost: power cycle),
  like any hook change. Manifest, shell, and record are read per request.
- Responses carry `Cache-Control: public, max-age=300` (hits) or `no-store`
  (misses) to bound CDN staleness explicitly.
- The build fails any app that declares a permalink without shipping the full
  OG tag block in its `index.html` (copy it from `pb_public/hello/`).

`hello` demos the feature: `/hello/<guestbook-record-id>` is a server-rendered
OG page for that entry.

#### Hook mode: computed permalinks

Some share links have no record behind them: the slug *is* the content (a
color in hex, a puzzle seed, a result encoded in the link). For those, an
app declares hook mode instead of a collection:

```json
"permalink": { "hook": true, "home": "default" }
```

and ships `pb_hooks/apps/<app>/permalink.js` (require-only, like
`content.js` and `mcp.js`):

```js
function resolve(ctx) {
  // ctx = { app, slug, isHome, origin, request }
  const spec = parse(ctx.slug)
  if (!spec) return null // -> 404 shell, no-store
  return {
    title: `...`, // plain text; escaped and clamped (~120) by the platform
    description: `...`, // plain text; clamped ~150
    image: `/_cubby/apps/<app>/og/${ctx.slug}.png`, // absolute http(s) or origin-relative
  }
}
module.exports = { resolve }
```

Everything else is the same handler: the route, the `<base>` injection, the
in-place tag rewrite (`og:url` is always the canonical `/<app>/<slug>`),
caching, the dot-free slug contract, `home`, and not-found handling. Absent
fields keep the shell's static tags. A `resolve` that throws is logged and
answered with the untouched shell, `no-store`, and a 500 (a 200 for the app
root), so a bug never takes the app down or gets unfurled. The app module
only decides what a slug says; it never serves the page, so the URL stays in
the app's own base and the platform keeps the escaping. An image the app
draws itself is served from its own `/_cubby/apps/<app>/...` route: only
crawlers fetch it, so its path never shows.

The build fails a hook-mode app without `permalink.js` and a manifest that
declares both `collection` and `hook` (at runtime a collection wins, and the
boot-time route registration skips a hook app whose module is missing).

## Modules and load order

cubby ships as layers, so a page pays only for what it uses:

| bundle | gz | what it is |
|---|---|---|
| `/js/core.js` | 1.5KB | the `cubby` namespace, `CubbyError`, escaping, the widget lifecycle, design tokens. No PocketBase. |
| `/js/platform.js` | 14.5KB | PocketBase: `config`, `identity`, `db`, `fs`, `ai`, `rooms`. |
| `/js/markdown.js` | 6.0KB | `cubby.markdown.render()`. |
| `/js/share.js` | 9.5KB | `cubby.share()` icon stack: share / QR / copy link (+ edit / delete). Mostly the vendored QR generator. |
| `/js/foundation.js` | 15.7KB | **deprecated** all-in-one (core + platform). Still built; do not use it in new apps. |

Core comes first and the backend is optional, not the other way round —
widgets like a preview-only markdown editor need no PocketBase at all, so a
static content app can load `core.js` + `markdown.js` and never fetch the SDK.

**Tag order is the dependency declaration.** `defer` scripts execute in
document order and there is no ready event, so the order below is the whole
contract — no polling, no loader:

```html
<link rel="stylesheet" href="/css/tokens.css" data-cubby-tokens />
<script src="/js/core.js" defer></script>
<script src="/js/platform.js" defer></script>
<script src="/js/markdown.js" defer></script>
<script src="app.js" defer></script>
```

Core first; platform next if the app needs a backend; `markdown.js` before
anything that renders markdown; your `app.js` last. As ES modules:
`import cubby from '/js/platform.esm.js'` (which imports `core.esm.js`
itself).

A missing **hard** dependency logs one `console.error` naming the corrective
tag order and attaches nothing. A missing **platform** is silent — a page
deliberately serving markdown with no backend is a supported configuration,
not a failure.

`scripts/core-tests.mjs` loads every app's real tag list in a vm, so a
mis-ordered page fails the build rather than the browser.

## Boot and configuration

- The app name is the first path segment (`_root` on `/`).
- One shared PocketBase SDK client, base URL = `location.origin` (everything
  is same-origin; `cubby.config.json`'s instanceUrl is only a fallback for
  non-browser contexts).
- `cubby.ready` resolves after the config fetch and auth restore. Boot is
  lazy: it starts on the first `cubby.ready` access, so tests and local dev
  can call `cubby.configure({ app, instanceUrl })` first.

```js
await cubby.ready
console.log(cubby.app)     // { name: 'hello', base: '/hello/' }
console.log(cubby.config)  // parsed cubby.config.json
```

`cubby.config.json` lives at the repo root (the single file a deployment
edits) and is copied into `pb_public/` by `npm run build:manifest` so the
foundation and the server hooks read the same registry.

## Errors

Every foundation method throws `CubbyError` with a `code`:
`auth_required`, `not_found`, `bad_path`, `bad_request`, `model_unknown`,
`provider_unconfigured`, `provider_error`, `config_unavailable`.

```js
try {
  await cubby.fs.read('missing.txt')
} catch (err) {
  if (err.code === 'not_found') console.log('no such file')
}
```

## Database: cubby.db

Collections are namespaced `<app>_<name>` by convention (hyphens in app names
become underscores). Write your own prefix, read anything: isolation between
apps is convention, not enforcement.

```js
const items = cubby.db.collection('items')        // -> '<app>_items'
const other = cubby.db.collection('hello/guestbook') // cross-app read

await items.create({ title: 'hi' })
const page = await items.getList(1, 20, { sort: '-created' })
await items.subscribe('*', (e) => console.log(e.action, e.record))
cubby.db.raw                                       // the PocketBase SDK client
```

The returned object is the PB SDK RecordService: the full PocketBase API
(getList, getFullList, getOne, create, update, delete, subscribe) works
as documented at pocketbase.io.

App collections are created by real migrations in `pb_migrations/`, named
`<timestamp>_app_<app>_<what>.js`. Default rules for app collections: read
everyone (`""`), write authenticated (`"@request.auth.id != ''"`).

## File storage: cubby.fs

Backed by the root-level `files` collection: one record per (app, path),
10MB per file, read public, write authenticated. Paths are always relative
to the current app; writes upsert.

```js
const meta = await cubby.fs.write('notes/note.txt', 'hello') // string | Blob | File
meta.url                                             // direct file URL (no extra call)
const text = await cubby.fs.read('notes/note.txt')   // utf-8 string
const blob = await cubby.fs.readBlob('notes/note.txt')
const url  = await cubby.fs.url('notes/note.txt')    // direct PB file URL
const list = await cubby.fs.list('notes/')           // [{ path, size, updated }]
await cubby.fs.remove('notes/note.txt')

// Cross-app reads are explicit:
const data = await cubby.fs.read('data.json', { app: 'otherapp' })
```

Paths are normalized (no leading slash, no `..`, no backslashes). String
writes get a content type from a small extension map. All fs calls disable
the PB SDK's request auto-cancellation so concurrent operations (e.g. two
images uploading at once) don't abort each other.

### Resumable uploads

A normal write is one request: on a slow or dropping connection a large
file can time out and has to start over. `cubby.fs.upload` sends a file in
chunks instead, into a file field of any record the signed-in user may
update (an app's own collection, not only the `files` collection), and
`cubby.fs.write(path, blob, { resumable: true })` does the same for a path.

```js
const result = await cubby.fs.upload(
  { collection: 'my_app_photos', id: record.id, field: 'image' },
  file,
  { onProgress: ({ sent, total }) => {}, signal }
)
result.file // the stored file name; refetch the record for the rest
```

The routes behind it (`pb_hooks/uploads.pb.js`, logic in
`pb_hooks/lib/uploads.js`):

| Route | What it does |
| --- | --- |
| `POST /_cubby/uploads` | Start, or resume the same file: `{ collection, id, field }` or `{ app, path }`, plus `name`, `size`, `chunkSize?`, `fingerprint?`. Answers `{ id, size, chunkSize, chunks, received }` |
| `PUT /_cubby/uploads/{id}/{seq}` | One chunk as the raw body; its length must be exactly `chunkSize` (the remainder for the last) |
| `GET /_cubby/uploads/{id}` | The same description, to see which chunks arrived |
| `POST /_cubby/uploads/{id}/complete` | Join the chunks and save the file on the target; `409 upload_incomplete` lists what is missing |
| `DELETE /_cubby/uploads/{id}` | Give up and free the chunks |

Chunks are 256 KiB by default, growing for big files so an upload stays
near 48 requests (bounds: 64 KiB to 8 MiB, at most 1000 chunks). The client
retries each chunk on its own with a growing wait, paces chunk starts
300 ms apart for PocketHost's request limit, and throws
`upload_interrupted` when the retries run out. Calling `upload` again with
the same bytes and target resumes: the client sends a SHA-256 of the file
as `fingerprint`, and a start that matches an unfinished upload of the same
person, target and size returns it with the chunks it already has. That
works across page reloads for 24 hours, after which uploads are swept.

Server-side the chunks are rows in the hook-only `upload_chunks`
collection, one stored file each, under an `uploads` row. Completing
streams them in order into a temporary file and saves that on the target
through PocketBase's normal validation, so the field's `maxSize` and
`mimeTypes` decide what is kept (`400 file_rejected`). The target record is
checked against its collection's update rule at start and again at
completion, with the file field present in the request body so a rule
that guards the field sees the change. A single-file field is replaced; a
multi-file field gets the file appended. A finished upload keeps its answer
on its row, so a client that lost the reply to `complete` can ask again.

## Markdown: cubby.markdown (opt-in)

Markdown rendering and editing ship as a separate bundle so apps that
don't use it pay zero bytes. Apps opt in with one extra tag, after core
(both defer, so execution order is guaranteed):

```html
<script src="/js/core.js" defer></script>
<script src="/js/markdown.js" defer></script>
```

Note it needs **core**, not the platform — `render()` works with no backend
at all. Add `platform.js` between them only if the app also needs one (paste
image upload does; nothing else in the module does).

The source lives in `foundation/src/markdown/` and builds to
`pb_public/js/markdown.js` (attaches `cubby.markdown`) and
`markdown.esm.js` (exports `render` and `createMarkdown`; `render` is pure
and runs in Node — `scripts/markdown-tests.mjs` tests the shipped
artifact). Its gzip budget is 8KB (currently ~4.3KB, since the editor moved out).

```js
el.innerHTML = cubby.markdown.render('# hi **there**')
cubby.markdown.render(md, { linkTarget: '_blank' })  // adds rel="noopener noreferrer"
cubby.markdown.injectStyles()        // idempotent; the editor calls it itself
```

## Editor: cubby.editor (opt-in)

A markdown textarea with live preview and paste/drop/attach file upload.
Needs `core.js` and `markdown.js` before it; the platform is optional.

```html
<script src="/js/core.js" defer></script>
<script src="/js/markdown.js" defer></script>
<script src="/js/editor.js" defer></script>
```

```js
const ed = cubby.editor(container, {          // container, or a selector string
  value: '',
  preview: true,                       // Write|Preview tabs; 'split' = live pane; false = none
  upload: { pathPrefix: 'uploads/' },  // or false to disable paste/drop/attach upload
  onChange(value) {}, onUpload({ name, path, url, kind }) {}, onError(err) {},
})
ed.value          // live accessor
ed.setValue(md)   // fires onChange and refreshes a visible preview
ed.images         // [{ name, path, url, kind }] images uploaded through this editor
ed.files          // every upload of any kind, images included
ed.element        // the mounted root
ed.preview        // the preview element
ed.focus(); ed.refresh(); ed.destroy()
```

The preview renders through **the same renderer** the app uses for the saved
value — `cubby.markdown.render`, read off the namespace at call time rather
than bundled, so `editor.js` is 2KB and there is exactly one renderer on the
page. What you see while typing is not an approximation of what gets stored.

**With no platform loaded the editor is a plain composer**: the preview still
works, upload is simply not wired, and nothing is logged. A page deliberately
serving markdown with no backend is a supported configuration, not a failure.

`cubby.markdown.editor` and `cubby.markdown.attachImageUpload` are forwarding
accessors kept for callers written before the split. They return the real thing
when `editor.js` is loaded, and otherwise throw a `CubbyError` with code
`editor_moved` naming the tag you are missing — rather than leaving a caller to
puzzle out "undefined is not a function" thrown from inside a minified bundle.
They can go once no caller uses them.

**Safety model: escaped by construction.** The renderer is a hand-rolled
GFM subset with no dependencies and no sanitizer, because none is needed:
every source character is escaped at emission, so raw HTML in markdown
input always renders as visible text, and URLs are vetted (http, https,
relative; mailto for links only — `javascript:` and friends become empty).
The returned string is safe for `innerHTML`; the contract breaks only if
an app concatenates raw user data around it. Subset cuts, documented and
deliberate: no raw HTML passthrough, no reference-style `[a][b]` links, no
setext headings, no indented code blocks, single-line list items.

**Paste/drop/attach file upload** (GitHub PR editor behavior): pasting or
dropping a file inserts `![Uploading name…](cubby-upload:<token>)` at the
cursor (`[Uploading name…]` without the bang for non-images), uploads to
`uploads/<userId>/<token>.<ext>` via `cubby.fs.write`, then swaps the
placeholder for `![name](url)` — a plain `[name](url)` link for
non-images — with the unique token keeping concurrent pastes
distinguishable, and edits using `setRangeText` so the undo stack
survives. Failures remove the placeholder and call `onError`; signed-out
pastes error with `auth_required` and insert nothing. Image types
(png/jpeg/gif/webp) come from the MIME type; any other file's storage
extension derives from its filename, falling back to `bin`. The
inline-scriptable types — svg, html/htm/xhtml, xml — are refused on all
paths, because PocketBase serves files with their declared content type
and they can script on the instance origin: paste/drop skip them silently
(so native text paste keeps working), while the picker reports
`unsupported_type` through `onError`. The **whole editor** — tabs, preview
pane, footer — is the drop target, highlighted with
`.cubby-md-dragover` while a file drag is over it, and an **Attach
files** button in a footer below the pane drives a hidden file input;
either way the markup lands at the current (or most recent) caret
position, even while the Preview tab is showing. The footer, like paste
upload itself, only renders when a platform is present and `upload` is
not `false`.

**Paste-a-URL linkification** (also GitHub editor behavior): with text
selected, pasting a lone http(s) URL wraps the selection as
`[selection](url)`; with no selection the paste stays native and the URL
goes in as plain text. Pure editing, so it works with no platform and
takes precedence-order care to stand aside for file pastes.

The wiring is also available standalone as
`cubby.editor.attachFileUpload(textarea, opts)` for a textarea outside the
widget — it returns a detach function carrying `detach.upload(file)` for
programmatic uploads. `cubby.editor.attachImageUpload` is the same
function under its pre-file-upload name, kept as an alias.

## Graph: cubby.graph (opt-in)

Node-and-edge diagrams in inline SVG. Core only, zero dependencies — no d3, no
mermaid, no canvas, because a static-files-only site cannot afford a renderer
script.

```html
<script src="/js/core.js" defer></script>
<script src="/js/graph.js" defer></script>
```

```js
cubby.graph('#diagram', {
  lanes: [{ id: 'browser', label: 'Browser' }],
  nodes: [{ id: 'app', lane: 'browser', column: 1, label: 'app.js', note: 'markdown **note**' }],
  edges: [{ id: 'e1', from: 'app', to: 'api', kind: 'http', label: 'REST' }],
  journeys: [{ id: 'load', label: 'Load a page', hue: 205, edges: ['e1'] }],
  kinds: { http: { hue: 205, dash: '' }, data: { hue: 145, dash: '7 4' } },
})
```

**Declarative data with no coordinates.** `lanes` give y, `column` gives x, and
one pass computes the rest. There is no force simulation: a diagram that
rearranges itself between visits cannot be referred to in prose. `column` is
1-based and unique within a lane — that is what makes layout a direct mapping
rather than a packing problem. Two nodes sharing a lane and column overlap,
which is reported rather than thrown, because half a diagram is more useful
than an exception.

**A journey is a list of edge ids, never node ids.** This is load-bearing: a
journey can only describe hops that were actually declared, and it lets "every
node no journey touches" be *derived* instead of maintained. Add an edge to a
journey and both update for free; the two cannot disagree. A node no journey
touches falls back to its own edges when highlighted — without that, hovering
it would dim the whole diagram and highlight nothing, which reads as a bug.

Other constraints worth knowing before editing it:

- **Plain wheel scrolls the page.** Only ⌘/Ctrl + wheel zooms, and with no
  modifier the listener does nothing at all — a canvas that swallows plain
  wheel traps a reader scrolling past it. Drag-to-pan and explicit zoom buttons
  carry the rest, with a visible hint, because a modifier key is not
  discoverable.
- **Everything reachable by hover is reachable by focus**, with an identical
  highlight state. No hover-only information, and every journey is rendered as
  prose beneath the canvas — the drawing is never the only copy. That text is
  what licenses hiding the popover on touch and below a narrow breakpoint.
- **No SVG `<title>` children.** It is SVG's accessible-name mechanism, but
  browsers also render it as a native tooltip after ~1s, on top of the designed
  popover, saying less, in a font you do not control. `role` + `aria-label`
  instead.
- **`pointer-events: none` on the popover**, or moving the cursor toward it
  hovers the popover, fires the edge's `mouseleave`, and it vanishes as you
  reach for it.
- Edge kinds differ by **dash pattern as well as hue** — six line colours on a
  dense diagram is more than colour alone can carry, and a dash survives
  greyscale printing and colour vision differences.
- Kinds, node types and journey hues are **config applied through custom
  properties** (`--cubby-graph-k-<kind>`, `--cubby-graph-d-<kind>`,
  `--cubby-graph-j-<journey>`), not enums duplicated in JS and CSS. A seventh
  kind is a data change, and a consumer with their own vocabulary can express
  it by redefining the property.
- Node and edge `note` fields are rendered through `cubby.markdown.render` when
  that module is loaded and as plain text when it is not. Callers never supply
  raw HTML: cubby already owns an escape-first renderer whose output is the one
  sanctioned `innerHTML` source.

`/docs/#flow` is the working example.

## Draw: cubby.draw (opt-in)

Ephemeral shared cursors and freehand marks. Needs core; uses `cubby.rooms`
when the platform is present and degrades to a private highlighter when it is
not.

```html
<script src="/js/core.js" defer></script>
<script src="/js/platform.js" defer></script>
<script src="/js/draw.js" defer></script>
```

```js
cubby.draw('main', {
  room: 'draw/page',     // default: one room per page, so pages do not share marks
  modifier: 'alt',       // alt | ctrl | meta | shift
  cursors: false,        // broadcast your pointer to peers (see below)
  segmentMs: 800,        // how often an in-progress stroke is flushed
  fadeMs: 5000, strokeWidth: 3, opacity: 0.42,
})
```

Hold the modifier and your pointer becomes a puck; hold and drag and you draw
a translucent line; release and the marks fade. **The local puck always shows**
— it costs nothing and works with no backend at all. **Broadcasting your cursor
to peers is off by default**, because every cursor sample is a presence write
and an SSE fan-out; marks are the feature, a live puck is the garnish.

### Whole paths, not point streams

A stroke is captured locally as a vector, simplified, and sent as **one event
per time-boxed segment** rather than as a stream of points. `cubby.rooms.emit()`
writes a database row per call, so the 50 ms point stream this feature is
usually built on would be ~20 rows/sec per drawer against a sweeper that clears
~16/sec. One path per ~800 ms is roughly 1/sec — about 16× less traffic, and it
is what makes the feature affordable on a durable event log at all.

Segments are flushed on a timer as well as on release, so a peer's latency is
bounded by `segmentMs` rather than by however long you keep drawing; each
carries its own duration so the receiver can replay it at the speed it was
drawn. Segments stitch by repeating their predecessor's last point.

Because a segment is self-contained there is **no stroke-end broadcast**, and
so none of the machinery one would need: no session ordinal to reconcile, no
retired set, no way for a point to arrive after its own end. A group's fade
timer is refreshed by activity rather than started by an end event, so a mark
cannot freeze on the page even if the last segment is lost.

### What is and is not persisted

`cubby.rooms` only ever subscribes to `create` and never reads event history,
so a late joiner sees nothing and a refresh clears the page. A row does exist
until the sweeper's `EVENTS_TTL_MS` (2 minutes) — the one place this departs
from "no persistence of any kind" — but it is never read after its realtime
moment.

Coordinates are anchor-relative: `x` as a fraction of the anchor's width, `y`
in document pixels from its top. Raw page coordinates misalign for the
commonest case there is — two people on wide monitors whose layout is identical
because the container is capped, differing only in left margin. What anchoring
cannot fix is reflow: below the cap, text wraps differently, so the same `y` is
a different line.

Marks render below a sticky nav and cursors above it. The marks layer is an
`<svg>`, and an outer `<svg>` establishes its own viewport and clips to it —
so unlike the cursors `<div>`, whose absolutely positioned children escape a
zero height happily, it needs a real height covering the document. It is reset
to zero before each measurement, because an absolutely positioned layer
contributes to the scrollable overflow area and measuring it while tall means
the document can only ever grow.

One modifier-hold is one group, so a multi-stroke scribble fades as a single
thing — but each press is its own subpath. Flattening them into one point list
draws a line from where you lifted to where you next pressed. Sharing requires sign-in
(`emit` and `join` both do); signed-out visitors get a private highlighter and
the chip says so rather than claiming otherwise.

## Preview: cubby.preview (opt-in)

Hover a link, see the page. Core only — no backend.

```html
<script src="/js/core.js" defer></script>
<script src="/js/preview.js" defer></script>
```

```js
const pv = cubby.preview(document.body, {
  selector: 'a[href]',   // which links to delegate to
  delay: 900,            // dwell before opening; applies to focus too
  scripts: false,        // true relaxes sandbox to allow-scripts
  allow: ['.example.com'],  // defaults to cubby.config.preview.frameable
})
pv.attach(el)   // wire a link outside the root; returns a disposer
pv.popover      // the popover element (handle.element is the mount target)
pv.hide(); pv.destroy()
```

**The constraint everything follows from: a frame blocked by
`X-Frame-Options` or a `frame-ancestors` CSP cannot be detected from
JavaScript.** No error event fires, and `load` may still run on the blocked
shell — so "try the iframe and fall back if it fails" is not implementable.
The fallback would never trigger and the reader would sit looking at a blank
box.

So framing is an **allowlist of hosts whose headers were actually measured**,
in `cubby.config.json` under `preview.frameable`. It is a measurement, not a
preference. Adding a host means checking it first:

```sh
curl -sI https://example.com/ | grep -iE 'x-frame-options|frame-ancestors'
```

and following any 301/302, since a redirect tells you nothing about the page
you would land on. Record the date you checked; headers change.

- Same-origin is always frameable and never needs listing.
- A leading dot means "subdomain of, at any depth" (`.example.com` admits
  `example.com` and `a.b.example.com`); no dot is an exact host.
- Both forms are asserted against hostile controls — `evilexample.com` and
  `x.example.com.evil.com` — in `scripts/core-tests.mjs`. A suffix rule that
  admits either passes every positive test while being useless.

A refused host still gets a card: title, Open link, description, and a note
naming the host that refused. Rendering nothing reads as a broken feature
rather than as a page that will not embed.

Frames are `sandbox=""` by default, and `allow-same-origin` is never paired
with `allow-scripts` — together they let a same-origin framed document remove
its own sandbox. There is deliberately **no `error` listener** on the iframe;
the only failure path is a timeout that recolours the loading overlay.

## Share: cubby.share (opt-in)

A row of compact icon buttons for one shareable URL — share (native sheet,
copy fallback), QR code in a dialog, copy link, and, when the app passes the
handlers, edit and delete. Extracted from the go app so every app with
shareable records renders the same stack. Core only — no backend.

```html
<script src="/js/core.js" defer></script>
<script src="/js/share.js" defer></script>
```

```js
cubby.share('#actions', {
  url: `${location.origin}/hang/${slug}`, // required, absolute
  label: `/hang/${slug}`,   // aria labels + QR heading (default: url)
  title: event.title,       // native share sheet title (default: label)
  share: false,             // no share button, for a url with a secret in it
  qr: false,                // no QR code button
  copy: false,              // no copy link button
  onEdit: () => { ... },    // passing a handler is what shows the button
  onDelete: () => { ... },  // ditto; any confirm() is the app's business
})
```

Guests see three buttons, owners five, less any the app turns off: the widget
never decides who is an owner — the app expresses it by passing (or not
passing) the handlers, and
real authorization stays in the collection rules. The handle is a standard
widget (`destroy()` removes the stack, its listeners, and any open QR
dialog). The QR generator (Kazuhiko Arase, MIT) is vendored inside the
bundle; nothing is fetched. Native share sheets take only http(s) URLs, so a
custom-scheme link goes to the sheet as text; if the sheet fails for any reason
but cancelling, the share button copies the link instead.

## Nav: cubby.nav (opt-in)

A sticky two-row site bar. Core only — no backend.

```html
<script src="/js/core.js" defer></script>
<script src="/js/nav.js" defer></script>
```

```js
const bar = cubby.nav('#sitebar', {
  pages: [{ href: '/', label: 'Home' }, { href: '/docs/', label: 'Docs' }],
  sections: 'main',        // where to look for sections (default: main, then body)
  globalRules: true,       // false to own scroll-margin-top / scroll-behavior yourself
})
bar.current()   // { page, section, actions } -- actions is the pinned slot
bar.refresh()   // re-derive row two after rendering sections with JS
bar.destroy()
```

**Row two is derived from the DOM, not declared.** A section opts in by
carrying `aria-labelledby` pointing at its own heading id:

```html
<section aria-labelledby="usage" data-nav-label="Usage">
  <h2 id="usage">Using the thing</h2>
</section>
```

That single id is the accessible name, the jump target *and* the nav label, so
a nav entry pointing at a section that no longer exists is unrepresentable
rather than merely unlikely. `data-nav-label` overrides a heading too long for
a bar. Sections with `hidden` are skipped — an entry that scrolls nowhere and
never highlights reads as broken.

The active section comes from an IntersectionObserver with a band just under
the bar, and **nothing clears it**: mid-section on a tall block nothing is in
the band, and the last answer standing is the right one. The bar measures
itself once, publishes the height as `--cubby-nav-height`, and re-measures on
resize; the two global rules it leaks (`scroll-margin-top` on ids and
`:target`, and smooth scrolling under `prefers-reduced-motion: no-preference`)
read that property, so they cannot disagree with the bar's real height.

When the active section changes, its pill is scrolled into view inside row two
— only when it is actually outside, never recentred, since sliding the row a
little at every section boundary is more distracting than an occasional jump.
It sets `scrollLeft` on that one container rather than calling
`scrollIntoView`, which walks every scrollable ancestor and can move the page
itself: the one thing a nav bar must never do to someone mid-scroll. The target
is clamped into the container's real range, so the first pill does not ask to
scroll to a negative offset and the last does not overshoot.

The bar is `position: fixed`, **not sticky**. Sticky only sticks while its
containing block is in view, and the mount point is a bare element exactly the
bar's height — so it scrolled out of view immediately and took the bar with it.
Being fixed means it occupies no space in normal flow, so the widget sets its
own mount element's height from the same measurement rather than pushing a body
padding rule onto the host; `destroy()` puts it back. The translucent
backdrop-blur background is applied only inside an `@supports` guard: a browser
without `backdrop-filter` rendering a see-through bar would have page content
legible straight through the labels, and an opaque bar is the correct
degradation.

`current().actions` is the pinned action area — other widgets mount their
triggers there without the bar having to know about them.

## Identity: cubby.identity

OAuth2 only; password auth is disabled platform-wide. One `users` auth
collection serves every app, and the SDK's localStorage auth store makes
login state shared across all apps on the origin automatically.

```js
cubby.identityChanged((user) => {
  console.log(user ? `hi ${user.name}` : 'signed out')
})                                    // fires immediately; returns unsubscribe

await cubby.identity.login('google')  // PB authWithOAuth2 popup flow
cubby.identity.user                   // user record | null
await cubby.identity.logout()
```

Identity changes propagate live: the foundation rebinds the shared realtime
connection so existing subscriptions keep working under the new identity,
and logout() lets subsystems clean up (rooms depart presence) before the
token is cleared. Apps only need `identityChanged` to re-render.

### OAuth provider setup

Register one redirect URI per provider:
`https://<HOST>/api/oauth2-redirect` (add both the custom domain and the
`<instance>.pockethost.io` variant if you use both).

- **Google**: console.cloud.google.com > APIs & Services > Credentials >
  Create OAuth client ID (Web application). Add the redirect URI. Copy client
  ID and secret.
- **GitHub**: github.com/settings/developers > New OAuth App. Homepage is
  your host; authorization callback is the redirect URI. Copy client ID and
  secret.

Enter both into the PocketBase admin UI (`https://<HOST>/_/` > users
collection > Edit collection > Options > OAuth2), and list the enabled
providers in `cubby.config.json` `oauthProviders` so login buttons render.

## AI: cubby.ai

Non-streaming chat through a server-side proxy (`POST /_cubby/ai/chat` in
`pb_hooks/ai.pb.js`). The JSVM cannot stream, so there is no streaming API in
v1 (see decisions.md). Anonymous calls are rejected; provider keys live in
PocketHost instance secrets and never reach the client.

```js
const res = await cubby.ai.chat({
  messages: [
    { role: 'system', content: 'you are an assistant' },
    { role: 'user', content: 'add 2 + 2' },
  ],
  model: 'claude-fable',              // registry alias; omit for the default
  options: { maxTokens: 500, temperature: 0.3 },
})
console.log(res.text, res.usage, res.model, res.provider)
```

Message content is a string or an array of parts: `{ type: 'text', text }`,
`{ type: 'image_url', image_url: { url } }`, where the url must be a
base64 `data:image/(jpeg|png|webp|gif)` URL (the provider never fetches
remote images on the deployment's behalf), and `{ type: 'image_file',
image_file: { collection, id, field, name? } }` (or `{ app, path }` for a
cubby.fs path) for an image the instance already stores.
`cubby.ai.fileImagePart(target)` builds that last one. The proxy checks
that the caller may view the record (the collection's view rule), that the
file is a JPEG, PNG, WebP or GIF by its first bytes and within
`maxImageBytes`, and then reads and encodes it itself after the rate
stamp, so a client on a slow connection never re-sends a photo it has
already uploaded. A file the caller may not see answers `404
file_not_found`, the same as one that does not exist. `cubby.ai.imagePart(fileOrBlob,
{ maxEdge = 1600, quality = 0.85 })` builds one from a File or Blob: it
decodes with EXIF orientation, scales the longest edge down to `maxEdge`,
flattens onto white and encodes a JPEG. Two options ride along with
`maxTokens`: `reasoning` (an effort level such as `'high'`, sent as
OpenRouter's `reasoning: { effort, exclude: true }`) and `webSearch` (`true`
or `{ maxResults }`, sent as the `web` plugin). Responses carry
`usage.reasoning` (reasoning tokens, already inside `usage.output`) and
`citations: [{ url, title }]` from web search annotations (`[]` otherwise).

Models are aliases in `cubby.config.json` `ai.models`; unknown aliases throw
`model_unknown` before any request. Every alias routes through OpenRouter's
chat completions endpoint (the registry entry's `id` is the OpenRouter model
id, e.g. `deepseek/deepseek-v4.1-flash-1214`), so one key reaches every vendor.
The hook resolves the alias, calls OpenRouter with the app's timeout
(`timeoutSeconds`, default 60), and normalizes to `{ text, usage: { input,
output, reasoning }, citations, model, provider }`. A missing
key returns `provider_unconfigured` naming the env var.

### Cost controls (per-app policy)

AI usage costs real money, so the proxy enforces each app's policy
server-side from the app's committed `cubby.json`:

```json
"ai": {
  "models": ["deepseek-flash"],     // allowlist of registry aliases; DEFAULT []
  "allowAnonymous": false,          // default false: signed-in users only
  "rateLimitSeconds": 60,           // min seconds between prompts per caller; 0 disables
  "allowedUsers": ["*@corp.com"],   // email globs; default []: any signed-in user
  "maxChars": 4000,                 // total input length cap (default 4000; 0 disables)
  "maxMessages": 16,                // message count cap (default 16)
  "maxTokens": 1000,                // clamp on options.maxTokens (default 1000)
  "messagePatterns": {              // per-role content regexes (default: none)
    "system": "^You greet people warmly in one short sentence\\.$",
    "user": ["^Say hello to .{1,80}!$", "^Wish .{1,80} a happy birthday!$"]
  },
  "maxImages": 0,                   // image parts per request (default 0: text only)
  "maxImageBytes": 8388608,         // decoded size cap per image (default 8 MB)
  "reasoning": [],                  // effort levels callers may request, e.g. ["high"]
  "webSearch": false,               // true (5 results) or { "maxResults": N } (1..25)
  "timeoutSeconds": 60              // provider timeout, clamped 10..300
}
```

No `ai` block means no AI: the empty allowlist rejects every model with
`model_not_allowed` (403). Rate limiting is per app per caller (user id, or
client IP for anonymous-enabled apps), stamped before the provider call so
failures are not free retries; violations return `rate_limited` (429) with
a `retryAfter` seconds field that `cubby.ai.chat` surfaces on the thrown
CubbyError.

`messagePatterns` turns an AI feature into a parameterized template: when
declared, EVERY message's role must have an entry and its content must
match at least one of that role's patterns (a single regex or a list), so
the browser cannot inject arbitrary prompts (unlisted roles are rejected
too; the hello app's greeting demo works this way). `allowedUsers`
gates usage to matching signed-in emails (`user_not_allowed`), and the size
caps return `content_too_long` (413). Content is checked in order: image
count (`images_not_allowed`, 403), image size (`image_too_large`, 413),
message count and text length (`maxChars` counts text parts only), then
patterns, which match each message's text parts joined with newlines. A
`reasoning` level outside the list, or `webSearch` without the policy key,
is `option_not_allowed` (403); a requested `maxResults` is clamped to the
policy's. All of these run before the rate stamp, so a rejected request
does not spend the caller's slot. The route accepts bodies up to 24 MB,
enough for two 8 MB images once base64-encoded. The app name in the request
is the caller's claim, so a forged claim can only ever reach policy
combinations some committed manifest already allows.

Keys: set `OPENROUTER_API_KEY` in the PocketHost dashboard (instance >
Secrets), then power the instance off and on.

## MCP: agent access (opt-in)

External agent sessions (Claude Code, or anything that speaks the Model
Context Protocol) can read and write an app's data through tools the app
defines, without a browser or a PocketBase session. `pb_hooks/mcp.pb.js`
registers two stateless Streamable-HTTP MCP servers, both JSON-RPC 2.0
over plain `application/json` (no SSE, no sessions):

- `POST /_cubby/mcp` serves platform-wide, read-only exploration tools.
  Bearer token from the `CUBBY_MCP_TOKEN` instance env var.
- `POST /_cubby/mcp/<app>` serves that app's own tools, defined in
  `pb_hooks/apps/<app>/mcp.js` and enabled by an `"mcp"` block in its
  `cubby.json`. Bearer token from `<APP>_MCP_TOKEN` (the slug in upper snake
  case, hyphens as underscores: `HELLO_MCP_TOKEN`, `MY_APP_MCP_TOKEN`).

Auth is a static bearer token compared in constant time, checked before the
body is parsed. A missing env var answers `503 not_configured`; a missing or
wrong token answers `401 unauthorized` with deliberately NO
`WWW-Authenticate` header, so MCP clients never start OAuth discovery
against PocketBase. A leaked app token opens only that app's tools; the
platform token opens only the platform tools. `GET` and `DELETE` on either
path answer `405` with `Allow: POST`; `Mcp-Session-Id` is never minted and
`MCP-Protocol-Version` is ignored. Two handshakes are answered from one
server description: the legacy `initialize` (protocol revisions 2025-03-26
through 2025-11-25, negotiated to the client's version when known) and the
2026-07-28 `server/discover`. A request that carries a modern protocol
version in `params._meta` (how 2026-07-28 clients such as current Claude
Code speak) gets that revision's result shape: `resultType: "complete"` on
every result plus the caching hints (`ttlMs`, `cacheScope: "private"`) on
`tools/list` and `server/discover`; `initialize`-era clients get the plain
shapes. Every dispatched message is HTTP 200 (or 202
with no body for notification-only requests); only parse errors (400 with a
`-32700` envelope), auth (401/503) and routing (404/405) use HTTP status.

The manifest block:

```json
"mcp": {
  "enabled": true,
  "description": "short serverInfo.title",
  "instructions": "optional; returned verbatim by the handshake"
}
```

There is no `tools` key (tools live in code so schema and handler cannot
drift) and no token override (the env var name is derived). The build fails
naming any app that enables `mcp` without shipping its module.

The module contract, `pb_hooks/apps/<app>/mcp.js` (require-only, so the
app-hook shim registers nothing for it at boot):

```js
module.exports = {
  tools: [{ name, description, inputSchema, annotations }], // MCP tool definitions
  call(name, args, ctx) { ... },
}
```

`ctx` is `{ app, slug, manifest, mcp, request, log }` (`app` is the
PocketBase app for DAO calls, `log` prefixes `[mcp:<slug>]`). `call` may
return a string (one text content item), an object with a `content` array
(passed through verbatim), or any other object (pretty JSON text plus
`structuredContent`). Throw an `Error` for a tool failure the model should
see (`isError: true` result); throw `{ code: 'invalid_params', message }`
for a bad request (JSON-RPC `-32602`). Tool names must match
`^[a-z][a-z0-9_]{0,63}$`; the module is validated at load and an invalid one
answers `500 mcp_module_invalid` naming the file. Arguments are checked
against each tool's `inputSchema` (a JSON Schema subset: type, required,
properties, additionalProperties:false, enum, min/max, minLength/maxLength,
pattern, items) before `call` runs. `pb_hooks/apps/hello/mcp.js` is the
reference module (`echo`, `guestbook_recent`).

Platform tools (`pb_hooks/lib/mcp-platform-tools.js`, all read-only):
`list_apps` (every manifest, hidden apps included, with each card's
`visibility`: `public`, `hidden` or `access`, domain rules resolved), `describe_app`
(manifest, the app's `<slug>_`-prefixed collections with rules, indexes and
fields, its MCP tools, and whether its token is configured, never the
value), `list_collections`, `query_records` (a PocketBase filter expression
with values bound through `{:name}` placeholders and a `params` object,
paged, parsed by PocketBase, never raw SQL), `get_record` and `read_app`
(the same markdown snapshot `GET /_cubby/content/<app>` serves; see below).
`list_apps` and `describe_app` also report `identityRequired`. Reads go
through the DAO, so hook-only collections are readable too: the caller holds
the operator token. System and `_`-prefixed collections are refused.

Limits: 1 MB request body, 20 messages per batch, text results truncated at
200k chars with a trailing `[truncated]`. Tool modules are loaded per
request but the JSVM caches `require`, so editing one needs a restart
(PocketHost: power cycle). On PocketHost the instance hibernates when idle,
so an agent's first call after a quiet spell pays the cold start.

Claude Code wiring, in the project's `.mcp.json` (`${VAR}` expands from the
agent's environment, so the token never lands in the file):

```json
{
  "mcpServers": {
    "hello": {
      "type": "http",
      "url": "https://<HOST>/_cubby/mcp/hello",
      "headers": { "Authorization": "Bearer ${HELLO_MCP_TOKEN}" }
    }
  }
}
```

Or one-off: `claude mcp add --transport http hello https://<HOST>/_cubby/mcp/hello --header "Authorization: Bearer $HELLO_MCP_TOKEN"`.

## Agent-readable content: /_cubby/content

Apps render in the browser, so an agent that curls `/<app>/` gets a shell:
empty lists, "loading..." placeholders, a discovery grid with no cards.
`pb_hooks/content.pb.js` serves a markdown snapshot of what each page shows
instead, publicly and with no setup:

- `GET /_cubby/content` is the discovery site: every visible app with its
  description and content link.
- `GET /_cubby/content/<app>` is the app's own `index.html` converted to
  markdown. Scripts, styles, `<head>`, form controls, and anything `hidden`,
  `aria-hidden="true"` or `display: none` are dropped. Headings, lists,
  links (made absolute), code blocks and tables survive. The app's optional
  content hook then fills in the live parts.
- `GET /_cubby/content/<app>/<route>` is one view of the app. A route is
  whatever follows `/<app>/` in the page URL. The deep link
  `/recipes/#/r/falernum` is `/_cubby/content/recipes/r/falernum`, because the
  fragment never reaches a server, so the agent spells it as a path. A
  leading `#` (or `%23`) is accepted and stripped. Only an app whose hook
  exports `route(ctx)` answers routes. Any other route is
  `404 route_not_found` as JSON, never the page shell with a 200.
- Responses are `text/markdown; charset=utf-8` with a 60s public cache.
  Errors are JSON `{ code, message }`: 400 `bad_request`, 404 `not_found` or
  `route_not_found`, 403 `identity_required`, or 500 `content_hook_failed`
  (a route hook threw). Snapshots are capped at 200k chars.

**The content hook**, `pb_hooks/apps/<app>/content.js`, is optional. Like
`mcp.js` it is required per request and is not a `.pb.js` file:

```js
module.exports = {
  sections(ctx) {
    const rows = ctx.publicRecords('recipes_items', { sort: 'title', limit: 200 })
    const list = rows.map((r) => `- [${r.title}](${ctx.contentUrl(`/r/${r.slug}`)})`).join('\n')
    return [{ target: 'recipe-list', markdown: list }]
  },
  route(ctx) {
    const m = /^\/r\/([a-z0-9-]+)$/.exec(ctx.route)
    if (!m) return null // 404 route_not_found
    const [r] = ctx.publicRecords('recipes_items', { filter: 'slug = {:s}', params: { s: m[1] }, limit: 1 })
    return r ? { title: r.title, markdown: r.body } : null
  },
}
```

A module exports `sections`, `route`, or both.

**`sections(ctx)` builds the app snapshot.** A section with `target`
replaces the contents of the element with that id, the container `app.js`
fills in a browser. A section without a target, or whose target is missing,
is appended under `## <title>`. A sections hook that throws or returns a bad
shape is logged and loses its sections, and the static page is still
served.

**`route(ctx)` builds one view.** It returns `{ title, markdown, pageUrl? }`,
or `null` when the route doesn't exist. `ctx.route` is normalized (`"/r/x"`,
no trailing slash). `pageUrl` overrides the default `/<app>/#<route>`, for
example where hello's views are real permalink paths. A route hook that
throws answers 500. A route snapshot has no static shell: its header names
the page and links back to the app snapshot. When a module exports `route`,
the static snapshot's own `#/...` links (and `/<app>/#/...`) become links to
the matching route snapshots.

`ctx` is `{ app, slug, manifest, route, origin, log, contentUrl,
publicRecords }`. `contentUrl(route)` is the absolute snapshot URL for a
route, so the app snapshot can link every item to its view.
`publicRecords(collection,
{ filter, params, sort, limit, fields })` is the only data access a hook
gets. It returns exactly the rows the collection's own `listRule` admits
for a signed-out request, so a snapshot never shows more than an anonymous
browser could already fetch. With `listRule ""` that is one query. A
conditional rule (`published = true || owner = @request.auth.id`) is
checked per row with `app.canAccessRecord` against an anonymous
`RequestInfo`, the same check REST list makes, paging in batches of 100
until `limit` rows pass or 2000 rows have been scanned. A superusers-only
rule (`null`) and system collections are refused. `limit` is clamped to
1..200 (default 20). Rows come back as plain JSON: `publicExport()` with
json fields parsed and dates as strings (`""` when unset). `fields` (an
array of public field names) trims each row to `id` plus those fields; it
saves serializing large columns, though the query still loads whole rows.
`pb_hooks/apps/hello/content.js` is the reference: guestbook entries in
the app snapshot, and one entry per route (`/_cubby/content/hello/<id>`,
mirroring its `/hello/<id>` permalinks).

**Identity-gated apps** declare an `access` block in `cubby.json`:

```json
"access": { "allowedUsers": ["me@example.com", "*@corp.com"] }
```

`allowedUsers` takes email globs. `[]` (or no key) means any signed-in user,
the same meaning as in `ai.allowedUsers`. If the block is present at all, the
content endpoint answers `403 identity_required` with no content, on every
route. `read_app`
fails the same way. The root snapshot and the app's `llms.txt` say "sign-in
required", and the build drops the page's content link. The server fails
closed on a malformed block, and the build rejects one naming the app.
The block does not gate the static page itself: the browser app still checks
`cubby.identity` for anything it shows.

The same block can scope the app's **discovery card** with
`"hidden": "access"` (see "Usage stats and the discovery site").

**Discovery.** An agent may hold nothing but a page URL, so the build puts
two pointers into every open app page and the root page, both tagged
`data-cubby-content` and rewritten on every build:

- **`<link rel="alternate" type="text/markdown" href="/_cubby/content/<app>">`**
  before `</head>`, for clients that read link relations.
- **A `<noscript>` paragraph** right after `<body>`, naming the snapshot URL
  and the deep-link rule. Tools that turn HTML into text usually drop
  `<head>`, but they run no JS and so keep noscript content. Browsers hide it.
  The snapshot converter drops noscript, so the hint never appears inside a
  snapshot.

The `llms.txt` files (see below) and the platform MCP `instructions` state
the same rule. `read_app` takes an optional `route`.

## Rooms: cubby.rooms

Presence and events over PocketBase realtime, which is SSE (not WebSocket).
Expect 100-500ms latency: fine for chat, presence, and casual multiplayer.

```js
const room = cubby.rooms.room('lobby')            // namespaced '<app>/lobby'

room.on('user.join',  (user) => {})
room.on('user.leave', (user) => {})
room.on('user.state', (prev, next, user) => {})
room.on('room.sync',  () => {})                   // roster rebuilt (load, rejoin, identity change)
room.on('announce',   (payload, user) => {})      // custom events

await room.watch()                                // observe only; works signed out
await room.join()                                 // requires auth; 20s heartbeat
room.users                                        // [{ user, state }]
await room.updateUserState({ score: 3 })
await room.emit('announce', { msg: 'here!' })
await room.leave()

cubby.rooms.room('otherapp/lobby')                // cross-app room, explicit
```

Custom event names must not start with `user.` or `room.` (reserved for
built-ins). User names in presence and events resolve only for signed-in
subscribers (user profiles are auth-gated); the client rebuilds its
subscriptions and roster on identity changes and fires `room.sync` so UIs
can re-render.

Implementation: `rooms_presence` holds one row per (room, user) with a
`seen` heartbeat; `rooms_events` holds fire-and-forget event rows. Realtime
subscriptions filter on the namespaced room id; creates/updates/deletes map
to join/state/leave. A sweeper (`pb_hooks/rooms.pb.js`) deletes presence
older than 60s (emitting user.leave for crashed clients via the delete
event) and events older than 10 minutes. On PocketHost, add a dashboard
webhook hitting `GET /_cubby/cron/sweep` on `@minutely` since `cronAdd` is
unreliable under hibernation (see decisions.md).

## Usage stats and the discovery site

`POST /_cubby/stats/visit` (pb_hooks/stats.pb.js) bumps an anonymous
per-app counter in the `app_usage` collection: one row per app with visits
and lastVisit, public read, hook-only writes (clients cannot forge values).
Only apps in sites.json are counted; any other well-formed name, unknown or
hidden, gets an empty 204 and no row. The foundation fires the beacon
automatically when an app boots in a browser; no user data is attached.

The discovery site builds its cards from sites.json (title, description,
icon, category, tags, and an `added` date stamped once per app by the
manifest build), offers search across all of those fields, and sorts by
name, newest, most visited, or recently used using the app_usage rows.
A button at its top right shows who is signed in and opens a menu to sign in
with any `cubby.config.json` `oauthProviders` entry, or to sign out; the
scoped cards and lobby presence follow identity changes without a reload.

`"hidden"` in `cubby.json` picks who sees an app's card:

| `hidden` | card shown to | lives in |
|---|---|---|
| absent / `false` | everyone | `pb_public/sites.json` |
| `true` (or a `_` prefix) | nobody | nowhere |
| `"access"` | signed-in users the app's `access.allowedUsers` admits (`[]`: anyone signed in) | `pb_hooks/scoped-sites.json` |
| `{ "on": [...], "except": [...] }` | everyone, unless a deployment host matches `on` (or `on` is absent) and none matches `except`; then nobody | `pb_public/sites.json` when shown |

Domain rules match the hostnames of `cubby.config.json` `domain` and
`instanceUrl`, not the request's Host header, and `parseVisibility`
(pb_hooks/lib/config.js) resolves them at build time. sites.json, llms.txt,
JSON-LD and the visit beacon therefore agree, and MCP `list_apps` resolves
the same hosts. Globs use `*` for any run of characters: `*.pockethost.io`
matches `cubby.pockethost.io` but not `pockethost.io`. hello and docs
declare `{ "except": ["cubby.pockethost.io"] }`: they're listed on the
upstream demo and hidden in every fork without the fork editing them.

Scoped cards are served per caller by `GET /_cubby/sites/scoped`
(pb_hooks/sites.pb.js): it reads the live manifests, matches the caller's
email against `access.allowedUsers` with the same globs as `ai`, takes
`added` from `scoped-sites.json`, and answers `Cache-Control: private,
no-store`. Signed out, the list is empty. The landing page paints
sites.json first, then merges these cards in (with a "private" chip) on
every identity change. Because sites.json, llms.txt, JSON-LD and app_usage
are all public, a scoped app appears in none of them: the build keeps it out
of each, and the visit beacon rejects it, so scoped cards have no usage
stats. The build fails on any other `hidden` value, or on `"access"`
without an `access` block. Like `hidden: true`, this hides the card, not
the page at `/<name>/`.

## llms.txt and structured data

The manifest build generates machine-readable metadata alongside the human
discovery site, all from the same source of truth (`cubby.json` files plus
`cubby.config.json`):

- **llms.txt** (llmstxt.org markdown): `pb_public/llms.txt` indexes every
  visible app plus the platform; each visible app gets
  `pb_public/<name>/llms.txt` built from its manifest (title, description,
  category, tags, and which cubby bundles its index.html loads). Generated
  files end with a `<!-- generated by cubby ... -->` marker comment; the
  build rewrites marked (or absent) files and never touches a file without
  the marker, so deleting the marker — or committing your own file first —
  opts an app into hand-authoring. Links are absolute when
  `config.domain`/`instanceUrl` is set, relative otherwise.
- **JSON-LD** (schema.org): the build injects one
  `<script type="application/ld+json" data-cubby-jsonld>` block per page —
  a WebSite + ItemList of visible apps on the root index.html, a
  WebApplication on each visible app's page — and replaces it in place on
  every run (append-before-`</head>` the first time). Hand-written JSON-LD
  without the `data-cubby-jsonld` attribute is never touched. Like the og
  rewrite, this pass is skipped entirely when no domain is configured:
  structured data with relative URLs helps nobody.
- **Content pointers**: every app page (and the root) gets a
  `<link rel="alternate" type="text/markdown" ... data-cubby-content />` and a
  `<noscript data-cubby-content>` hint pointing at its `/_cubby/content`
  snapshot. Each per-app llms.txt links the snapshot and states the
  deep-link rule, and the root llms.txt describes the endpoint, its routes
  and the platform MCP. Apps with an `access` block get the "sign-in required" line instead
  of a link (see "Agent-readable content").

Hidden apps (underscore prefix, `"hidden": true` or `"hidden": "access"`)
appear in neither, and
`_template` gets nothing. Both outputs are pure functions of the manifests
and config — no dates or hashes — so rebuilds are byte-stable and CI's
drift check applies to them like any other committed artifact.

## Local development

```
npm run dev     # downloads/caches PocketBase into .pb/, serves on :8090
npm run seed    # demo data for hello (local only)
node scripts/smoke.mjs   # runs the bundle against the local server
```

Path routing means no DNS tricks: `http://localhost:8090/hello/`. The local
superuser is `local@cubby.test` / `cubby-local-dev` (admin UI at `/_/`).
Set `PB_HTTP=127.0.0.1:8091` to use another port.

## Deployment

`deploy.yml` runs on push to main: `npm ci`, rebuild the bundles +
`sites.json` + `pb_hooks/scoped-sites.json` + the llms.txt files + the
JSON-LD blocks + the config copy,
fail if committed artifacts drifted, then
sync via PocketHost's phio CLI (SFTP, port 2222, Ed25519 deploy key), then
power cycle the instance through the mothership API and health-check it back
up, so hooks, migrations, and permalink routes registered at boot are live
when the run goes green.
Secrets: `PHIO_USERNAME`, `PHIO_PASSWORD`, `PHIO_INSTANCE_NAME`. The deploy
step is skipped when secrets are absent, so the template ships inert.

Manual deploys: `npx phio login`, `npx phio link <instance>`, `npm run deploy`.
phio syncs `pb_public/`, `pb_hooks/`, and `pb_migrations/` and never touches
`pb_data`. PocketBase applies pending migrations automatically on restart;
after a manual deploy, power-cycle the instance yourself (see decisions.md) —
only the CI workflow restarts it for you.

Fallback without phio: any SFTP mirror against `ftp.pockethost.io:2222`
(username = PocketHost account email, auth via an SSH key registered in the
dashboard under Account > Keys) into the `<instance>/` directory.

## Platform limits worth knowing (PocketHost)

- Instances hibernate when idle; the first request after wake is slow.
- Rate limits: 1000 req/hr/IP, 15 concurrent/IP, 250 concurrent/instance.
  The 20s presence heartbeat spends ~180 req/hr per joined tab.
- `pb_public` is CDN-cached at the edge with `max-age=14400`: deployed
  changes to static files (including the foundation bundle and app HTML)
  can serve stale for up to 4 hours. Verify a fresh deploy with a
  cache-busting query (`/js/core.js?v=anything`), which bypasses the
  cached key and hits the origin.
- Hooks run in a synchronous JSVM: no Node APIs, no fetch, no timers, no
  Promises. `$http.send` buffers whole responses.
