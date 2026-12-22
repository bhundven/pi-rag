# Accessibility

pi-rag is a terminal extension: it takes text in and gives text out. That suits assistive
technology, but it does not make accessibility automatic. This document records what the project
commits to, what it does not claim, and how to report a barrier.

## Status

Experimental and pre-1.0. The commitments below apply to the documentation and to tool output, and
they are checked by hand at review time. **There is no automated accessibility check**, and no formal
conformance claim: the project has not been audited against WCAG or any other standard, and claiming
otherwise would be a promise nobody here can keep.

## What the project commits to

### Documentation

- **Plain Markdown.** Every document is Markdown that renders to semantic HTML: real headings, real
  lists, real tables. No layout built from tables, no text inside images.
- **Ordered headings.** Heading levels do not skip, so a page can be navigated by heading alone.
- **Table headers.** Every table has a header row, so a screen reader can announce which column a
  cell belongs to.
- **No image-only information.** Nothing that matters is conveyed only by an image. Where a diagram
  exists, the surrounding prose carries the same content.
- **No colour-only meaning.** Meaning is carried by words, not colour or glyphs — "no results"
  rather than an empty box, "disabled" rather than a red dot.
- **Descriptive link text.** No "click here". A link reads sensibly out of context.
- **Plain language.** Short sentences; jargon defined on first use.

### Tool output

Tools return plain text to the host agent — **no ANSI escape codes, no box drawing, no cursor
addressing**. A result that was cut says so rather than truncating silently, so the agent and the
person reading the transcript can both tell that something was withheld.

The extension does not take over the terminal, does not use a full-screen UI, and does not require a
pointer.

### Relevant design choices

- **Text-only is the normal case, not a degraded one.** `describe_image` exists so an image can be
  turned into words for a text-only model or a screen reader.
- **Local by default.** Nothing is contacted until an embedding endpoint is configured, so the user
  controls what leaves the machine.
- **Errors are messages, not stack traces.** A missing configuration, a refused endpoint or an empty
  index produces an explanatory message naming the thing to fix.
- **A silent fallback is treated as a bug.** If a feature cannot run — no grammar, no endpoint, no
  index — it says so. Returning a fallback's output as though it were the real thing wastes a
  reader's time and is indistinguishable from a malfunction.

## Known gaps

An honest list, not a roadmap:

- **No automated accessibility checks.** Nothing in CI verifies heading order, table headers or
  link text. It is a review responsibility, and review is one person.
  [#39](https://github.com/bhundven/pi-rag/issues/39) is the part a linter can decide.
- **The terminal belongs to the host.** Font size, contrast, cursor and screen-reader interaction
  come from the terminal and from pi, not from this extension. Where pi's own interface is the
  barrier, the fix belongs upstream.
- **Retrieval quality is an access issue.** A tool that returns the wrong file wastes everyone's
  time, and disproportionately the time of someone working through a screen reader. Ranking quality
  is treated as a correctness problem, not a nicety.
- **English only.** No documentation in other languages.
- **Latency is an access issue too.** A search that takes seconds is not merely slow; it is a
  barrier for anyone working through a serial interface. This is one reason indexing performance is
  measured rather than assumed.

## Reporting a barrier

Open an issue: <https://github.com/bhundven/pi-rag/issues/new?labels=accessibility>

Say what you were trying to do, what you used, and where it broke down. A specific example — "the
results table has no header row, so my screen reader reads every cell as an unlabelled value" — is
worth more than a general observation, and it can be fixed.

To report privately, email <bryanhundven@gmail.com> with `pi-rag accessibility` in the subject.
Security problems use a different process: see [SECURITY.md](SECURITY.md).

A report is acknowledged. A change that alters a commitment above updates this document in the same
change.
