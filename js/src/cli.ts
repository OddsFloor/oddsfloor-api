#!/usr/bin/env node
// The `oddsfloor` command. `npx -y oddsfloor mcp` runs the MCP server on stdio, which is what an MCP client's config
// starts. stdout belongs to the protocol there, so everything else this prints goes to stderr.

import { optionsFromEnv, runMcpServer } from "./mcp.js";
import { VERSION } from "./version.js";

const USAGE = `oddsfloor ${VERSION}

Usage:
  oddsfloor mcp        Run the OddsFloor MCP server on stdio, for Claude Desktop, Claude Code, Cursor
                       and other MCP clients. Reads your key from ODDSFLOOR_API_KEY.
  oddsfloor --version  Print the version.

Get a key (or a free 3-day trial key) at https://oddsfloorapi.com/
Docs: https://oddsfloorapi.com/api-docs
`;

const [command, ...rest] = process.argv.slice(2);

if (command === "mcp" && rest.length === 0) {
  // A client that goes away mid-answer closes our stdout: that's the end of the session, not an error to report.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(0);
    throw error;
  });
  await runMcpServer(optionsFromEnv());
  process.exit(0);
} else if (command === "--version" || command === "-v") {
  process.stdout.write(`${VERSION}\n`);
} else if (command === "--help" || command === "-h" || command === "help") {
  process.stdout.write(USAGE);
} else {
  process.stderr.write(command ? `oddsfloor: unknown command "${[command, ...rest].join(" ")}"\n\n${USAGE}` : USAGE);
  process.exitCode = 2;
}
