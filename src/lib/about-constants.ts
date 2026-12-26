/**
 * Reserved HomeContent key toggling whether /about renders an editor-authored custom page
 * (stored in CustomPage with slug "about") instead of the dedicated built-in About page.
 * Intentionally omitted from HOME_FIELDS so only adminProcedure (`home.setAboutMode`) can change it.
 */
export const ABOUT_CUSTOM_MODE_KEY = "about.useCustom";

/** Reserved slug for the optional editor-authored alternative About page. */
export const ABOUT_PAGE_SLUG = "about";
