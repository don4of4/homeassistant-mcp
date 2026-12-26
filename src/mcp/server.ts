import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  Tool as McpTool
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export interface Tool {
  name: string;
  description: string;
  parameters: z.ZodType<any>;
  execute: (params: any) => Promise<any>;
}

/** Tool listing shared by the stdio and HTTP transports. */
export function describeTool(tool: Tool): McpTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.parameters, { target: 'draft-7' }) as McpTool['inputSchema']
  };
}

/** Serve the given tools over stdio. */
export async function startStdioServer(name: string, version: string, tools: Tool[]): Promise<void> {
  const server = new Server({ name, version }, { capabilities: { tools: {} } });
  server.onerror = (error) => console.error('[MCP Error]', error);
  process.on('SIGINT', async () => {
    await server.close();
    process.exit(0);
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map(describeTool) }));

  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = tools.find(t => t.name === params.name);
    if (!tool) {
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${params.name}`);
    }
    const args = tool.parameters.safeParse(params.arguments ?? {});
    if (!args.success) {
      throw new McpError(ErrorCode.InvalidRequest, `Invalid ${params.name} arguments`);
    }
    try {
      const result = await tool.execute(args.data);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `Error: ${error}` }], isError: true };
    }
  });

  await server.connect(new StdioServerTransport());
  console.error(`${name} server running on stdio`);
}
