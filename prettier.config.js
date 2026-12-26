/** @type {import('prettier').Config & import('prettier-plugin-tailwindcss').PluginOptions} */
const config = {
  plugins: ["prettier-plugin-tailwindcss"],
  // Tailwind v4 requires the CSS entry stylesheet so custom @theme tokens and @utility rules sort accurately.
  tailwindStylesheet: "./src/styles/globals.css",
};

export default config;
