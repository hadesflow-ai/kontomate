/** The page's <main> (src/components/AppShell.tsx): where "Skip to content" and "Back to top" put the keyboard. */
export const MAIN_ID = "main";
export const focusMain = () => document.getElementById(MAIN_ID)?.focus({ preventScroll: true });
