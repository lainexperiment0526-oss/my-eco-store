import { defineMcp } from "@lovable.dev/mcp-js";
import listAppsTool from "./tools/list-apps";
import listCategoriesTool from "./tools/list-categories";

export default defineMcp({
  name: "openapp-mcp",
  title: "OpenApp Directory",
  version: "0.1.0",
  instructions:
    "Public tools for browsing the OpenApp directory: search approved apps and list categories. All data returned is intentionally public.",
  tools: [listAppsTool, listCategoriesTool],
});
