/** The spellings of the user's name (settings.own_names), one per line in the form. */
export const namesFrom = (text: string): string[] => [...new Set(text.split("\n").map((n) => n.trim().replace(/\s+/g, " ")).filter(Boolean))];
