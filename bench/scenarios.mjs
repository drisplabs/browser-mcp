/**
 * Benchmark scenarios.
 *
 * Each scenario:
 *   name     unique id, stable across runs (the baseline is keyed by it)
 *   fixture  page under bench/fixtures/ that is navigated to before measuring
 *   reset    'each' = re-navigate before every iteration (for state-mutating
 *            tools), 'once' = navigate once and repeat the call on the same page
 *   setup    unmeasured calls after the reset. A step with `as` stores the
 *            first eid of its response (a `find`) under that name.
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
];
