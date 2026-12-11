/**
 * The search combobox: the query is its parent's, the open list and the highlighted option are
 * its own. Options match on their label, case-insensitively; the first match is highlighted.
 */
import * as Schema from 'effect/Schema';
import * as UiSchema from 'effect/ui/UiSchema';
import * as Html from 'effect/ui/html/Html';
import { icon } from './icons.ts';
import { opaque } from './model.ts';
import type { ArchitectureSearchOption } from './telemetry.ts';

const SearchMessage = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Focused: {},
  Blurred: {},
  PressedKey: { key: Schema.String },
  Picked: { label: Schema.String },
  Cleared: {},
  Highlighted: { index: Schema.Finite },
});

const SearchEvents = UiSchema.TaggedEnum({ Changed: { query: Schema.String } });

const listLimit = 60;

export const matchingOptions = (
  options: ReadonlyArray<ArchitectureSearchOption>,
  query: string,
) => {
  const normalized = query.trim().toLowerCase();
  const seen = new Set<string>();
  const matches: Array<ArchitectureSearchOption> = [];
  for (const option of options) {
    if (seen.has(option.id) || !option.label.toLowerCase().includes(normalized)) continue;
    seen.add(option.id);
    matches.push(option);
    if (matches.length === listLimit) break;
  }
  return matches;
};

export const SearchBox = Html.component({
  name: 'SearchBox',
  props: Schema.Struct({
    query: Schema.String,
    options: opaque<ReadonlyArray<ArchitectureSearchOption>>(),
  }),
  model: Schema.Struct({ open: Schema.Boolean, active: Schema.Finite }),
  message: SearchMessage,
  events: SearchEvents,
}).make({
  init: () => ({ open: false, active: 0 }),
  update: {
    Typed: ($, { value }) =>
      $.set({ open: true, active: 0 }).emit(SearchEvents.Changed({ query: value })),
    Focused: ($) => $.evolve({ open: true, active: 0 }),
    Blurred: ($) => $.evolve({ open: false }),
    Highlighted: ($, { index }) => $.evolve({ active: index }),
    Cleared: ($) => $.evolve({ active: 0 }).emit(SearchEvents.Changed({ query: '' })),
    Picked: ($, { label }) =>
      $.evolve({ open: false }).emit(SearchEvents.Changed({ query: label })),
    PressedKey: ($, { key }) => {
      const matches = matchingOptions($.props.options, $.props.query);
      switch (key) {
        case 'ArrowDown':
          return $.evolve({
            open: true,
            active: $.model.open ? Math.min(matches.length - 1, $.model.active + 1) : 0,
          });
        case 'ArrowUp':
          return $.evolve({ open: true, active: Math.max(0, $.model.active - 1) });
        case 'Escape':
          return $.model.open
            ? $.evolve({ open: false })
            : $.emit(SearchEvents.Changed({ query: '' }));
        case 'Enter': {
          const picked = $.model.open ? matches[$.model.active] : undefined;
          return picked === undefined
            ? $.evolve({ open: false })
            : $.evolve({ open: false }).emit(SearchEvents.Changed({ query: picked.label }));
        }
      }
      return $.model;
    },
  },
  view: (h, model) => {
    const { query, options } = h.props;
    const matches = model.open ? matchingOptions(options, query) : [];
    const active = Math.min(model.active, matches.length - 1);
    const listId = 'search-options';
    return h.div.class('search').children(
      icon(h, 'search', { size: 14, className: 'search-icon' }),
      h.input
        .class('search-input')
        .attrs({
          type: 'search',
          placeholder: 'Find span, service, or method',
          'aria-label': 'Find span, service, or method',
          'aria-keyshortcuts': '/',
          role: 'combobox',
          'aria-autocomplete': 'list',
          'aria-expanded': model.open && matches.length > 0 ? 'true' : 'false',
          'aria-controls': listId,
          'aria-activedescendant':
            active >= 0 && model.open ? `search-option-${active}` : undefined,
          autocomplete: 'off',
          spellcheck: 'false',
          'data-search-input': '',
        })
        .value(query)
        .on('input', ({ value }) => SearchMessage.Typed({ value }))
        .on('focus', () => SearchMessage.Focused())
        .on('blur', () => SearchMessage.Blurred())
        .on(
          'keydown',
          ({ key }) =>
            key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' || key === 'Escape'
              ? SearchMessage.PressedKey({ key })
              : undefined,
          { preventDefault: true },
        ),
      query.length > 0 &&
        h.button
          .class('btn ghost icon-xs search-clear')
          .attrs({ type: 'button', 'aria-label': 'Clear search' })
          .on('click', SearchMessage.Cleared())
          .children(icon(h, 'x', { size: 12 })),
      model.open &&
        h.div
          .class('search-popup')
          .attrs({
            id: listId,
            role: 'listbox',
            'aria-label': 'Matching spans, services and methods',
          })
          .children(
            matches.length === 0
              ? h.div.class('search-empty').children('No span, service, or method found.')
              : matches.map((option, index) =>
                  h.div
                    .key(option.id)
                    .class('search-option', index === active && 'active')
                    .attrs({
                      id: `search-option-${index}`,
                      role: 'option',
                      'aria-selected': index === active ? 'true' : 'false',
                    })
                    .on('pointerenter', () => SearchMessage.Highlighted({ index }))
                    .on('pointerdown', () => SearchMessage.Picked({ label: option.label }), {
                      preventDefault: true,
                    })
                    .children(
                      h.span.class('search-option-label').children(option.label),
                      h.span
                        .class('search-option-meta')
                        .children(`${option.group} · ${option.domain}`),
                      option.label === query &&
                        icon(h, 'check', { size: 14, className: 'search-check' }),
                    ),
                ),
          ),
    );
  },
});
