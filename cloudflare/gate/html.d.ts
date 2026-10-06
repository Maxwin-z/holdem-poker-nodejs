// Wrangler's default module rules bundle .html imports as text.
declare module "*.html" {
  const html: string;
  export default html;
}
