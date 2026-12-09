// The product's name and its one-line position, in one place. The server and the browser both read these.
// A deployment can show a different name by setting FACET_APP_NAME; this is the name used when it does not.

export const DEFAULT_APP_NAME = 'Holon';

/** What the product is, in one plain sentence. Shown on the sign-in page and at the top of the agent guide. */
export const POSITION_LINE = 'Project management for people and agents.';

/** One line about where the name comes from. Shown on the sign-in page only while the app carries the default name. */
export const NAME_NOTE = { mark: 'Holon', text: 'A holon is a whole and a part at once. Every task here is one.' };

/** The name as an identifier: lower case, dashes for anything that is not a letter or a digit. Used where a name must be one word. */
export const slugOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'tasks';

/** The name as the start of a shell variable: HOLON for "Holon". Used in the example commands. */
export const envPrefixOf = (name: string): string => slugOf(name).toUpperCase().replace(/-/g, '_');
