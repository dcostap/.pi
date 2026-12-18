# web-smart-fetch

Pi extension for:

- `fetch_url` — one smart URL fetch tool with GitHub-special handling and focused-question support
- `firecrawl_search` — Firecrawl-backed search
- `firecrawl_crawl` — Firecrawl-backed site crawl

## Design

- cheap/local extraction first
  - HTML main-content extraction with Defuddle
  - Turndown/plain-text fallback if Defuddle cannot extract the page
- deterministic ordinary-page handling
  - usable extracted content up to the configured threshold is returned directly
  - the fast model is used for focused questions, oversized summaries, and ambiguous quality only
- GitHub repository and `/tree/` URLs put a checkout on disk, so the agent explores it with its own file tools
  - each ref has its own checkout at `github-cache/<owner>/<repo>/<ref>`, updated with a `--depth=1` fetch on each request
  - a new checkout is full when the GitHub trees API reports 500 MB of files or less at that commit; when GitHub cannot report the size, it is full for 20,000 files or less
  - other checkouts are sparse: the root files are on disk, each requested folder is added and stays, and `<ref>.files.txt` lists every file
  - the listing shows two levels below the requested path, and a `/tree/` URL to a file includes its text
  - `fetch_url` does not answer a `prompt` for a repository or folder; the agent explores the checkout itself
  - Git LFS files are not downloaded
- other GitHub URLs use the cheapest targeted path
  - `raw.githubusercontent.com` files are fetched directly and never wait on a repository cache lock
  - GitHub `/blob/` pages are rewritten to direct raw-file requests
  - GitHub commit and pull-request URLs use the API and include the actual patch (with a bounded preview for unusually large diffs)
  - Git/API operations and repository-lock waits time out after five minutes
- weak local extraction escalates automatically
  - Jina Reader first
  - Firecrawl if configured
  - credential-bearing/signed URLs never escalate to third-party readers automatically
- HTTP errors, empty responses, challenge pages, thin HTML, and JS shells are explicit escalation signals
- fetch results include selected strategy, status, timing, extraction sizes, truncation state, and per-attempt diagnostics
- abort-aware concurrency limiting protects parallel `fetch_url` batches
- response bodies are streamed with hard limits before raw artifacts or PDFs are parsed
- URL routing normalizes Markdown-wrapped or punctuation-damaged URLs, rejects unsupported protocols and URL credentials, preserves transport-significant punctuation/slashes, and emits stable deduplication keys
- a small adapter registry owns GitHub/YouTube special handling and rewrites supported Apple Developer pages to Sosumi Markdown while preserving the Apple canonical URL; cross-origin rewrites do not forward query values
- oversized results auto-summarize with:
  - the configured `fastCheap` model role (`/fast-model status`, `/fast-model set provider/model`)
- if `fetch_url` gets a `prompt`, it answers from the bounded fetched text, including GitHub files and API payloads; weak ordinary extraction may escalate to Firecrawl when configured
- fetch artifacts are saved locally in per-request, atomically unique directories; focused GitHub API payloads are available as `content.txt`
- Firecrawl crawl failures/cancellations are errors, and crawl startup plus polling share one deadline
- every billable Firecrawl request checks the live team balance first and fails closed if the balance cannot be read
- Firecrawl search, scrape fallback, and crawl start stop when credits reach the configured minimum reserve
- Firecrawl tools load only when startup validation confirms valid credentials and credits above the reserve
- missing, invalid, unreachable, or depleted Firecrawl accounts add no tools, commands, or prompt instructions
- fetched content is explicitly framed as untrusted data for fast-model quality checks and summaries

## Config

Set Firecrawl via env:

```bash
set FIRECRAWL_API_KEY=fc-...
```

Or create:

`%USERPROFILE%\.pi\web-smart-fetch.json`

With `PI_CODING_AGENT_DIR`, put this file beside the configured agent directory.
For example, `profile/agent` uses `profile/web-smart-fetch.json`.
Fetch artifacts and caches remain in local application data.

```json
{
  "firecrawlApiKey": "fc-...",
  "firecrawlMinimumCredits": 100,
  "summaryThresholdChars": 18000,
  "previewChars": 5000,
  "maxConcurrentFetches": 4,
  "maxTextResponseBytes": 5242880,
  "maxPdfResponseBytes": 26214400,
  "maxFirecrawlResponseBytes": 20971520
}
```

The character limits can also be set with `WEB_SMART_FETCH_SUMMARY_THRESHOLD_CHARS` and
`WEB_SMART_FETCH_PREVIEW_CHARS`.

`firecrawlMinimumCredits` defaults to `100`. Set it with `FIRECRAWL_MINIMUM_CREDITS` if needed.
Use `/firecrawl-credits` to show the live balance, plan total, reserve, and reset time.

Resource limits can also be set with:

- `WEB_SMART_FETCH_MAX_CONCURRENCY`
- `WEB_SMART_FETCH_MAX_TEXT_BYTES`
- `WEB_SMART_FETCH_MAX_PDF_BYTES`
- `WEB_SMART_FETCH_MAX_FIRECRAWL_BYTES`

## Install deps

From `~/.pi` in Git Bash:

```bash
npm ci --prefix agent/extensions/web-smart-fetch --ignore-scripts
```

For YouTube captions, install [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation) and [Deno](https://deno.com/) on `PATH`. Use an official yt-dlp executable with [EJS support](https://github.com/yt-dlp/yt-dlp/wiki/EJS). The extension calls yt-dlp without a JavaScript runtime flag, so use Deno, its default runtime.

For GitHub checkouts, have Git on `PATH`. The Windows TLS fallback also uses `curl.exe`. The [configuration section](#config) covers the optional Firecrawl key.

Then reload Pi:

```text
/reload
```
