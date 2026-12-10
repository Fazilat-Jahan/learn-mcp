// Files imported with Vite's ?raw suffix (policy documents, the question set)
// arrive as their text.
declare module "*?raw" {
  const text: string;
  export default text;
}
