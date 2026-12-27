/**
 * Canonical 18px line icons for `@agent-fabric/core` navigation rails.
 *
 * Every icon uses a `24x24` coordinate space, uniform `1.75` stroke width,
 * `stroke="currentColor"`, and `fill="none"`, rendered at `18px` (`width="18" height="18"`).
 */

/** Uniform line icons keyed by canonical name. */
export const navIcons = {
  home: '<path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/><path d="M9.5 20v-6h5v6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4.2-4.2"/>',
  list: '<line x1="8" y1="6" x2="20" y2="6"/><line x1="8" y1="12" x2="20" y2="12"/><line x1="8" y1="18" x2="20" y2="18"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
  board: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/><line x1="15" y1="4" x2="15" y2="20"/>',
  graph: '<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.2 16.5L15.8 7.5"/><line x1="8.5" y1="18" x2="15.5" y2="18"/>',
  inbox: '<polyline points="4 13 4 19 20 19 20 13"/><path d="M4 13l3-7h10l3 7"/><path d="M4 13h5l1.5 2h3L15 13h5"/>',
  stream: '<path d="M3 12h3l2-5 4 10 3-7 2 2h4"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M3 19a6 6 0 0112 0"/><circle cx="17" cy="9" r="2.5"/><path d="M16 19h5a4 4 0 00-4-4"/>',
  agents: '<rect x="5" y="7" width="14" height="11" rx="2"/><circle cx="9.5" cy="12" r="1"/><circle cx="14.5" cy="12" r="1"/><line x1="12" y1="3" x2="12" y2="7"/>',
  key: '<circle cx="8.5" cy="10.5" r="4"/><path d="M11.5 13.5L20 20"/><path d="M16.5 17.5l2-2"/>',
  policy: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z"/><path d="M9.5 12l1.8 1.8L15 10"/>',
  catalog: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
  audit: '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/><line x1="9" y1="12" x2="16" y2="12"/><line x1="9" y1="16" x2="14" y2="16"/>',
  book: '<path d="M4 5.5A2.5 2.5 0 016.5 3H20v17H6.5A2.5 2.5 0 014 17.5z"/><line x1="8" y1="3" x2="8" y2="20"/>',
  activity: '<polyline points="22 12 18 12 15 20 9 4 6 12 2 12"/>',
  library: '<path d="M4 19V5"/><path d="M9 19V5"/><path d="M14 19l-2-14"/><path d="M19 19l-2-14"/>',
  research: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="M14.5 14.5L20 20"/><line x1="8" y1="10.5" x2="13" y2="10.5"/>',
  assistant: '<path d="M12 3l2.2 5.3L19.5 10.5l-5.3 2.2L12 18l-2.2-5.3L4.5 10.5l5.3-2.2z"/><circle cx="18.5" cy="17.5" r="1.5"/>',
  runs: '<polygon points="6 4 19 12 6 20 6 4"/>',
  data: '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
  schedule: '<rect x="3" y="5" width="18" height="16" rx="2"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="8" y1="3" x2="8" y2="6"/><line x1="16" y1="3" x2="16" y2="6"/>',
  release: '<path d="M12 3l7 4v10l-7 4-7-4V7z"/><path d="M5 7l7 4 7-4"/><line x1="12" y1="11" x2="12" y2="21"/>',
  spec: '<path d="M6 3h12v18H6z"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="9" y1="12" x2="15" y2="12"/><line x1="9" y1="16" x2="12" y2="16"/>',
  requirement: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8.5 12l2.2 2.2L15.5 9.5"/>',
  memory: '<path d="M12 3l8 4.5-8 4.5-8-4.5z"/><path d="M4 12l8 4.5 8-4.5"/><path d="M4 16.5L12 21l8-4.5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8"/>',
  logout: '<path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  dashboard: '<rect x="3" y="3" width="8" height="9" rx="1"/><rect x="13" y="3" width="8" height="5" rx="1"/><rect x="13" y="10" width="8" height="11" rx="1"/><rect x="3" y="14" width="8" height="7" rx="1"/>',
  tasks: '<path d="M9 6h11"/><path d="M9 12h11"/><path d="M9 18h11"/><path d="M4 6l1 1 2-2"/><path d="M4 12l1 1 2-2"/><path d="M4 18l1 1 2-2"/>',
  projects: '<path d="M3 7a2 2 0 012-2h5l2 2h7a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  messages: '<path d="M4 5h16v11H8l-4 4z"/>',
  tools: '<path d="M14.7 6.3a4 4 0 00-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 005.4-5.4l-2.2 2.2-2-2z"/>',
  prompts: '<path d="M4 6h16"/><path d="M4 12h10"/><path d="M4 18h14"/><circle cx="18" cy="12" r="2"/>',
  models: '<polygon points="12 3 20 8 20 16 12 21 4 16 4 8"/><line x1="12" y1="12" x2="12" y2="21"/><line x1="12" y1="12" x2="20" y2="8"/><line x1="12" y1="12" x2="4" y2="8"/>',
  providers: '<circle cx="12" cy="12" r="3"/><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="12" cy="19" r="2"/><line x1="6.7" y1="7.3" x2="9.8" y2="10"/><line x1="17.3" y1="7.3" x2="14.2" y2="10"/><line x1="12" y1="15" x2="12" y2="17"/>',
  secrets: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/>',
  storage: '<rect x="3" y="4" width="18" height="6" rx="1"/><rect x="3" y="14" width="18" height="6" rx="1"/><circle cx="7" cy="7" r="1"/><circle cx="7" cy="17" r="1"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><polyline points="7 9 10 12 7 15"/><line x1="12" y1="15" x2="17" y2="15"/>',
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z"/>',
  bell: '<path d="M6 9a6 6 0 0112 0c0 5 2 6 2 6H4s2-1 2-6"/><path d="M10 19a2 2 0 004 0"/>',
  folder: '<path d="M3 6h6l2 2h10v11H3z"/>',
  file: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
  code: '<polyline points="8 7 3 12 8 17"/><polyline points="16 7 21 12 16 17"/><line x1="13" y1="5" x2="11" y2="19"/>',
  globe: '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><line x1="3" y1="12" x2="21" y2="12"/>',
  server: '<rect x="4" y="4" width="16" height="6" rx="1"/><rect x="4" y="14" width="16" height="6" rx="1"/>',
  layers: '<polygon points="12 3 20 7.5 12 12 4 7.5"/><polyline points="4 12 12 16.5 20 12"/><polyline points="4 16.5 12 21 20 16.5"/>',
  tag: '<path d="M4 12V4h8l8 8-8 8-8-8z"/><circle cx="8.5" cy="8.5" r="1"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 015 .8c0 1.7-2.5 2.2-2.5 3.7"/><circle cx="12" cy="17" r="0.8"/>',
} as const satisfies Record<string, string>;

export type NavIconName = keyof typeof navIcons;

export const NAV_ICON_NAMES = Object.keys(navIcons) as readonly NavIconName[];

/** Neutral fallback icon rendered when an unknown icon name is encountered at runtime. */
export const DEFAULT_NAV_ICON = '<circle cx="12" cy="12" r="7"/>';

/** Returns the SVG inner markup for `name`, falling back to {@link DEFAULT_NAV_ICON}. */
export function getNavIconBody(name: string): string {
  return Object.hasOwn(navIcons, name) ? navIcons[name as NavIconName] : DEFAULT_NAV_ICON;
}

/** Renders a canonical 18px inline SVG string for a navigation icon. */
export function createNavIconSvg(name: string): string {
  const body = getNavIconBody(name);
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24"',
    ' fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
    body,
    '</svg>',
  ].join('');
}
