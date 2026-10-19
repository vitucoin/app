// Минимальные объявления node-модулей для тестов (в проекте нет @types/node):
// мок api.telegram.org на node:http (index-webhook) и чтение каталога миграций.
declare module "node:http" {
  export interface IncomingMessage {
    url?: string;
    method?: string;
    on(event: string, cb: (chunk?: unknown) => void): void;
  }
  export interface ServerResponse {
    writeHead(status: number, headers?: Record<string, string>): unknown;
    end(body?: string): unknown;
  }
  export interface Server {
    listen(port: number, host: string, cb?: () => void): Server;
    close(cb?: () => void): Server;
    address(): unknown;
    on(event: string, cb: (err?: unknown) => void): Server;
    removeListener(event: string, cb: (err?: unknown) => void): Server;
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;
}

// Дополнение к node-globals.d.ts: список файлов каталога миграций.
declare module "node:fs" {
  export function readdirSync(path: string): string[];
}
