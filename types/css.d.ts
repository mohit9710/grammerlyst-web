// Lets TypeScript accept side-effect stylesheet imports such as `import "./roleplay.css"`.
// (CSS modules keep their own, more specific `*.module.css` typing from Next.js.)
declare module "*.css";
