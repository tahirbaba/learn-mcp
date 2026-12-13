// The built widgets (npm run build:widgets) are imported as text with Vite's ?raw.
declare module "*.html?raw" {
  const html: string;
  export default html;
}

// Skill files (step 10) are imported as text too.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
