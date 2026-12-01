/**
 * Benchmark scenarios.
 *
 * Each scenario:
 *   name     unique id, stable across runs (the baseline is keyed by it)
 *   fixture  page under bench/fixtures/ that is navigated to before measuring
 *   reset    'each' = re-navigate before every iteration (for state-mutating
 *            tools), 'once' = navigate once and repeat the call on the same page
 *   setup    unmeasured calls after the reset. A step with `as` stores the
 *            first eid of its response (a `find`) under that name, or, with
 *            `match` (a regex string), its first capture group.
 *   before   unmeasured calls before every measured call, after any reset and
 *            setup (e.g. go_back before timing go_forward on a 'once' page)
 *   iterations, warmup
 *            optional caps on the run's --iterations / --warmup, for scenarios
 *            that wait out a timeout on purpose
 *   measure  the call that is timed. String args of the form `$name` are
 *            replaced with captured eids, and `$url:<file>` with a fixture URL.
 *
 * Eids are always resolved at runtime with `find`; never hard-code them.
 *
 * heavy.html deliberately exceeds the snapshot's 2000-node cap (max_nodes), so
 * only rows up to ~219 are in the snapshot. Keep find/scroll_to targets there.
 */

export const scenarios = [
  // ---- Navigation ----------------------------------------------------------
  {
    name: 'navigate:form->simple',
    fixture: 'form.html',
    reset: 'each',
    measure: { tool: 'navigate', args: { url: '$url:simple.html' } },
  },
  {
    name: 'navigate:simple->heavy',
    fixture: 'simple.html',
    reset: 'each',
    measure: { tool: 'navigate', args: { url: '$url:heavy.html' } },
  },
  {
    name: 'reload:simple',
    fixture: 'simple.html',
    reset: 'once',
    measure: { tool: 'reload', args: {} },
  },
  {
    name: 'go_back:form->simple',
    fixture: 'simple.html',
    reset: 'each',
    setup: [{ tool: 'navigate', args: { url: '$url:form.html' } }],
    measure: { tool: 'go_back', args: {} },
  },
  {
    // go_back (unmeasured) before every iteration makes the forward entry
    // available again without a full re-navigation.
    name: 'go_forward:simple->form',
    fixture: 'simple.html',
    reset: 'once',
    setup: [{ tool: 'navigate', args: { url: '$url:form.html' } }],
    before: [{ tool: 'go_back', args: {} }],
    measure: { tool: 'go_forward', args: {} },
  },
  {
    // Documents today's behaviour on a page that always has a request open.
    // The first poll starts just after DOMContentLoaded, so the network-idle
    // wait never sees quiet and runs to its 5 s timeout
    // (NAVIGATION_NETWORK_IDLE_TIMEOUT_MS). Capped iterations keep the run short.
    name: 'navigate:simple->longpoll',
    fixture: 'simple.html',
    reset: 'each',
    iterations: 3,
    warmup: 0,
    measure: { tool: 'navigate', args: { url: '$url:longpoll.html' } },
  },
  {
    // Same page, but the poll starts before DOMContentLoaded. navigate resets
    // the network tracker after DOMContentLoaded, so the open request is not
    // counted and the page is reported idle after the 500 ms quiet window.
    name: 'navigate:simple->longpoll-early',
    fixture: 'simple.html',
    reset: 'each',
    iterations: 3,
    warmup: 0,
    measure: { tool: 'navigate', args: { url: '$url:longpoll.html?early' } },
  },

  // ---- Session -------------------------------------------------------------
  {
    name: 'list_pages:simple',
    fixture: 'simple.html',
    reset: 'once',
    measure: { tool: 'list_pages', args: {} },
  },
  {
    // Closes the only page; the next reset's navigate opens a fresh one.
    name: 'close_page:simple',
    fixture: 'simple.html',
    reset: 'each',
    setup: [{ tool: 'list_pages', args: {}, as: 'page', match: 'page_id="([^"]+)"' }],
    measure: { tool: 'close_page', args: { page_id: '$page' } },
  },

  // ---- Observation ---------------------------------------------------------
  {
    name: 'snapshot:simple',
    fixture: 'simple.html',
    reset: 'once',
    measure: { tool: 'snapshot', args: {} },
  },
  {
    name: 'snapshot:heavy',
    fixture: 'heavy.html',
    reset: 'once',
    measure: { tool: 'snapshot', args: {} },
  },
  {
    name: 'find:simple',
    fixture: 'simple.html',
    reset: 'once',
    measure: { tool: 'find', args: { kind: 'link' } },
  },
  {
    name: 'find:heavy',
    fixture: 'heavy.html',
    reset: 'once',
    measure: { tool: 'find', args: { kind: 'button', label: 'Row 200' } },
  },
  {
    name: 'get_element:simple',
    fixture: 'simple.html',
    reset: 'once',
    setup: [{ tool: 'find', args: { kind: 'link', label: 'Pricing' }, as: 'target' }],
    measure: { tool: 'get_element', args: { eid: '$target' } },
  },
  {
    name: 'screenshot:simple',
    fixture: 'simple.html',
    reset: 'once',
    measure: { tool: 'screenshot', args: {} },
  },
  {
    name: 'read_page:simple',
    fixture: 'simple.html',
    reset: 'once',
    measure: { tool: 'read_page', args: {} },
  },

  {
    name: 'snapshot:iframe',
    fixture: 'iframe.html',
    reset: 'once',
    measure: { tool: 'snapshot', args: {} },
  },
  {
    name: 'snapshot:shadow',
    fixture: 'shadow.html',
    reset: 'once',
    measure: { tool: 'snapshot', args: {} },
  },
  {
    name: 'find:shadow',
    fixture: 'shadow.html',
    reset: 'once',
    measure: { tool: 'find', args: { kind: 'button', label: 'Toggle' } },
  },

  // ---- Canvas --------------------------------------------------------------
  {
    name: 'inspect_canvas:canvas',
    fixture: 'canvas.html',
    reset: 'once',
    setup: [{ tool: 'find', args: { kind: 'canvas' }, as: 'target' }],
    measure: { tool: 'inspect_canvas', args: { eid: '$target' } },
  },

  // ---- Interaction ---------------------------------------------------------
  {
    name: 'click:spa-load-more',
    fixture: 'spa.html',
    reset: 'each',
    setup: [{ tool: 'find', args: { kind: 'button', label: 'Load more' }, as: 'target' }],
    measure: { tool: 'click', args: { eid: '$target' } },
  },
  {
    name: 'click:open-modal',
    fixture: 'modal.html',
    reset: 'each',
    setup: [{ tool: 'find', args: { kind: 'button', label: 'Open preferences' }, as: 'target' }],
    measure: { tool: 'click', args: { eid: '$target' } },
  },
  {
    name: 'type:form',
    fixture: 'form.html',
    reset: 'each',
    setup: [{ tool: 'find', args: { kind: 'textbox', label: 'Full name' }, as: 'target' }],
    measure: { tool: 'type', args: { eid: '$target', text: 'Ada Lovelace' } },
  },
  {
    name: 'press:tab',
    fixture: 'form.html',
    reset: 'once',
    measure: { tool: 'press', args: { key: 'Tab' } },
  },
  {
    name: 'select:form',
    fixture: 'form.html',
    reset: 'each',
    setup: [{ tool: 'find', args: { kind: 'combobox', label: 'Country' }, as: 'target' }],
    measure: { tool: 'select', args: { eid: '$target', value: 'Germany' } },
  },
  {
    name: 'hover:simple',
    fixture: 'simple.html',
    reset: 'once',
    setup: [{ tool: 'find', args: { kind: 'button', label: 'Hover target' }, as: 'target' }],
    measure: { tool: 'hover', args: { eid: '$target' } },
  },
  {
    name: 'scroll:heavy',
    fixture: 'heavy.html',
    reset: 'once',
    measure: { tool: 'scroll', args: { direction: 'down', amount: 800 } },
  },
  {
    name: 'scroll_to:heavy',
    fixture: 'heavy.html',
    reset: 'each',
    setup: [{ tool: 'find', args: { kind: 'button', label: 'Row 210' }, as: 'target' }],
    measure: { tool: 'scroll_to', args: { eid: '$target' } },
  },

  {
    // Button inside a same-origin iframe. Each click only rewrites a status
    // line, so repeating it on one page is deterministic.
    name: 'click:iframe-button',
    fixture: 'iframe.html',
    reset: 'once',
    setup: [{ tool: 'find', args: { kind: 'button', label: 'Apply code' }, as: 'target' }],
    measure: { tool: 'click', args: { eid: '$target' } },
  },
  {
    // Button two open shadow roots deep.
    name: 'click:shadow-button',
    fixture: 'shadow.html',
    reset: 'once',
    setup: [{ tool: 'find', args: { kind: 'button', label: 'Save settings' }, as: 'target' }],
    measure: { tool: 'click', args: { eid: '$target' } },
  },
  {
    // Viewport coordinates; the canvas sits at x 16..616, y 48..448.
    name: 'drag:canvas',
    fixture: 'canvas.html',
    reset: 'once',
    measure: {
      tool: 'drag',
      args: { source_x: 116, source_y: 148, target_x: 316, target_y: 298 },
    },
  },
  {
    name: 'wheel:canvas',
    fixture: 'canvas.html',
    reset: 'once',
    measure: { tool: 'wheel', args: { x: 316, y: 248, deltaY: 120 } },
  },

  // ---- Forms ---------------------------------------------------------------
  {
    name: 'get_form:form',
    fixture: 'form.html',
    reset: 'once',
    measure: { tool: 'get_form', args: {} },
  },
  {
    name: 'get_field:form',
    fixture: 'form.html',
    reset: 'once',
    setup: [{ tool: 'find', args: { kind: 'textbox', label: 'Email' }, as: 'target' }],
    measure: { tool: 'get_field', args: { eid: '$target' } },
  },

  // ---- Network -------------------------------------------------------------
  {
    name: 'list_network_calls:spa',
    fixture: 'spa.html',
    reset: 'once',
    measure: { tool: 'list_network_calls', args: {} },
  },
  {
    // One click first, so the recorder holds a /api/delay call to match.
    name: 'search_network_calls:spa',
    fixture: 'spa.html',
    reset: 'once',
    setup: [
      { tool: 'find', args: { kind: 'button', label: 'Load more' }, as: 'more' },
      { tool: 'click', args: { eid: '$more' } },
    ],
    measure: {
      tool: 'search_network_calls',
      args: { url_pattern: '/api/delay', include_headers: true },
    },
  },
];
