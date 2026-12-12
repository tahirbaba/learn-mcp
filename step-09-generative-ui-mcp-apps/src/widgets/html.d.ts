// The built widgets (npm run build:widgets) are imported as text with Vite's ?raw.
declare module "*.html?raw" {
  const html: string;
  export default html;
}
