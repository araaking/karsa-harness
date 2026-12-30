// `import path from "….wasm" with { type: "file" }` yields the path of the file: on disk when run from
// source, inside the executable when built with `bun build --compile`.
declare module "*.wasm" {
  const path: string;
  export default path;
}
