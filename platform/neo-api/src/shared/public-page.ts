import { TYPOGRAPHY_CSS } from "./typography";

/**
 * The look of Neo's public reading pages: legal pages and the docs guide.
 * The values match landing/landing-parent.html, so the homepage and the pages it links to read as one site.
 */
export const PUBLIC_PAGE_HEAD = `<link rel="icon" type="image/png" href="/assets/brand/neo/neo-mark-128.png">
  <meta name="theme-color" content="#ffffff">
  <meta name="color-scheme" content="light">`;

export const PUBLIC_PAGE_STYLES = `
    ${TYPOGRAPHY_CSS}
    :root {
      --bg: #ffffff; --surface: #edf3f3; --text: #13201d; --text-muted: #4b5a57; --field: #6f7e7b; --line: #d5dedd; --bubble: #cdefd9;
      --header: 4rem; --gutter: 1.25rem; --page: 88rem; --measure: 65ch;
      --s2: 0.5rem; --s3: 0.75rem; --s4: 1rem; --s5: 1.5rem; --s6: 2rem; --s7: 3rem; --s8: 4rem; --s9: 6rem;
      --target: 2.75rem; --r1: 4px; --r2: 12px;
      --press: 180ms cubic-bezier(0.23, 1, 0.32, 1);
    }
    @media (min-width: 48em) { :root { --gutter: clamp(2rem, 3.8vw, 4rem); } }
    *, *::before, *::after { box-sizing: border-box; }
    html { scrollbar-gutter: stable; scroll-padding-top: calc(var(--header) + var(--s4)); -webkit-text-size-adjust: 100%; scrollbar-color: var(--field) var(--surface); }
    body { margin: 0; background: var(--bg); color: var(--text); font: var(--neo-weight-regular) var(--neo-text-body)/var(--neo-leading-body) var(--neo-font-sans); font-kerning: normal; -webkit-font-smoothing: antialiased; }
    ::selection { background: var(--bubble); color: var(--text); }
    h1, h2, h3, p { margin: 0; }
    h1, h2, h3 { font-weight: var(--neo-weight-strong); line-height: var(--neo-leading-heading); letter-spacing: var(--neo-tracking-heading); text-wrap: balance; }
    h1 { font-size: var(--neo-text-title); line-height: var(--neo-leading-display); letter-spacing: var(--neo-tracking-display); }
    p, li, dd { text-wrap: pretty; overflow-wrap: break-word; }
    a, button { -webkit-tap-highlight-color: transparent; touch-action: manipulation; transition: background-color var(--press), color var(--press), opacity var(--press); }
    a:active, button:active { opacity: 0.6; }
    a { color: inherit; text-underline-offset: 0.18em; text-decoration-thickness: 1px; }
    :focus-visible { outline: 2px solid var(--text); outline-offset: 3px; border-radius: var(--r1); box-shadow: 0 0 0 3px var(--bg); }
    .skip { position: absolute; left: var(--s4); top: var(--s2); transform: translateY(-200%); z-index: 60; background: var(--text); color: var(--bg); padding: var(--s2) var(--s4); border-radius: var(--r2); }
    .skip:focus { transform: none; }
    .wrap { width: min(100% - 2 * var(--gutter), var(--page)); margin-inline: auto; }
    .site-header { position: sticky; top: 0; z-index: 30; height: var(--header); background: var(--bg); }
    .site-header .wrap { height: 100%; display: flex; align-items: center; justify-content: space-between; gap: var(--s4); }
    .brand { display: inline-flex; flex: none; align-items: center; gap: var(--s2); min-height: var(--target); text-decoration: none; font: var(--neo-weight-strong) 1.3125rem/1.2 var(--neo-font-sans); }
    .brand img { display: block; width: 30px; height: 30px; }
    .brand small { color: var(--text-muted); font-size: 1em; font-weight: var(--neo-weight-regular); }
    .site-footer { padding-block: var(--s6); color: var(--text-muted); font-size: var(--neo-text-small); }
    .site-footer .wrap { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: var(--s3) var(--s6); }
    .site-footer nav { display: flex; flex-wrap: wrap; gap: 0 var(--s5); }
    .site-footer a { display: inline-flex; align-items: center; min-width: var(--target); min-height: var(--target); }
    .site-footer a[aria-current="page"] { color: var(--text); font-weight: 600; text-decoration: none; }
    @media (hover: hover) {
      .brand:hover { color: var(--text-muted); }
      a:hover { text-decoration-thickness: 3px; }
      .site-footer a:hover { color: var(--text); }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; scroll-behavior: auto !important; }
    }
    @media print { .site-header, .site-footer nav, .skip { display: none; } }`;
