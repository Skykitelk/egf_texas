declare global {
    const Editor: {
        Project: { path: string };
        Panel: {
            open(name: string): void;
            define(options: any): any;
        };
        Dialog: {
            select(options?: {
                title?: string;
                path?: string;
                type?: "directory" | "file";
                button?: string;
                multi?: boolean;
                filters?: Array<{ name?: string; extensions?: string[] }>;
                extensions?: string;
            }): Promise<{ canceled?: boolean; filePaths?: string[] } | string[] | null>;
        };
        Message: {
            request(pkg: string, message: string, ...args: any[]): Promise<any>;
            send(pkg: string, message: string, ...args: any[]): void;
        };
    };
}

export {};
