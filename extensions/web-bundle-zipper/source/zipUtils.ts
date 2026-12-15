import fs from 'fs';
import path from 'path';
import archiver from 'archiver';

/**
 * 固定时间戳：1980-01-01 00:00:00（ZIP/DOS 时间格式的合法下界）。
 * 用本地时区构造，保证写入 ZIP 的 DOS 字段在任何机器上都是同一组值。
 */
const FIXED_DATE = new Date(1980, 0, 1, 0, 0, 0);

interface ZipEntry {
    name: string;
    fullPath: string;
    isDir: boolean;
}

function collectEntries(sourceDir: string, prefixInZip: string): ZipEntry[] {
    const out: ZipEntry[] = [];
    const rootPrefix = prefixInZip ? `${prefixInZip.replace(/^\/+|\/+$/g, '')}/` : '';

    const walk = (dir: string, rel: string) => {
        const names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const name of names) {
            const fullPath = path.join(dir, name);
            const relName = rel ? `${rel}/${name}` : name;
            const stat = fs.lstatSync(fullPath);
            if (stat.isSymbolicLink()) {
                // 符号链接不打包，避免指向目录外或形成环
                continue;
            }
            if (stat.isDirectory()) {
                out.push({ name: rootPrefix + relName, fullPath, isDir: true });
                walk(fullPath, relName);
            } else if (stat.isFile()) {
                out.push({ name: rootPrefix + relName, fullPath, isDir: false });
            }
        }
    };

    walk(sourceDir, '');
    return out;
}

/**
 * 流式压缩目录到 zip（内容一致时必然产出字节一致的 zip）。
 *
 * 可复现性依赖四点：
 * 1. 条目按路径排序写入（不依赖 readdir 返回顺序）；
 * 2. 每个条目使用固定时间戳（不写入源文件 mtime）；
 * 3. 压缩参数固定（deflate level 6）；
 * 4. 逐条串行写入并等待 "entry" 事件——archiver 的 file() 需要先异步 stat，
 *    并发入队时条目顺序会随 I/O 完成顺序漂移，必须等一条落盘再写下一条。
 *
 * 不写入目录条目：解压端只需要文件，目录由路径隐式创建。
 * 这样同样内容在任意时间、任意机器上压缩，MD5 都相同，发布时可直接服务端复制。
 */
export async function zipDirectoryToFile(
    sourceDir: string,
    outZipPath: string,
    prefixInZip = '',
): Promise<void> {
    const output = fs.createWriteStream(outZipPath);
    const archive = archiver('zip', {
        zlib: { level: 6 },
        forceLocalTime: true,
    });

    const finished = new Promise<void>((resolve, reject) => {
        output.on('close', () => resolve());
        output.on('error', reject);
        archive.on('error', reject);
        archive.on('warning', (err: Error & { code?: string }) => {
            if (err.code !== 'ENOENT') {
                reject(err);
            }
        });
    });

    archive.pipe(output);

    try {
        for (const entry of collectEntries(sourceDir, prefixInZip)) {
            if (entry.isDir) {
                continue;
            }
            const written = waitEntry(archive);
            archive.file(entry.fullPath, {
                name: entry.name,
                date: FIXED_DATE,
            });
            await written;
        }
        void archive.finalize();
        await finished;
    } catch (error) {
        archive.abort();
        throw error;
    }
}

/** 等待上一条 entry 真正写入后再继续，保证条目顺序稳定 */
function waitEntry(archive: archiver.Archiver): Promise<void> {
    return new Promise((resolve) => {
        archive.once('entry', () => resolve());
    });
}

/** 递归删除目录 */
export function removeDir(dirPath: string) {
    if (fs.existsSync(dirPath)) {
        fs.rmSync(dirPath, { recursive: true, force: true });
    }
}

/** 生成 web.zip（不含 assets 目录）与 cdn.zip（仅 assets） */
export async function zipPublishSplit(dest: string, webZipPath: string, cdnZipPath: string) {
    await zipWebWithoutAssets(dest, webZipPath);
    const assetsDir = path.join(dest, 'assets');
    if (fs.existsSync(assetsDir)) {
        await zipDirectoryToFile(assetsDir, cdnZipPath, 'assets');
    } else {
        await zipEmptyArchive(cdnZipPath);
    }
}

async function zipWebWithoutAssets(dest: string, outZipPath: string): Promise<void> {
    const output = fs.createWriteStream(outZipPath);
    const archive = archiver('zip', {
        zlib: { level: 6 },
        forceLocalTime: true,
    });

    const finished = new Promise<void>((resolve, reject) => {
        output.on('close', () => resolve());
        output.on('error', reject);
        archive.on('error', reject);
    });

    archive.pipe(output);

    try {
        for (const fileName of fs.readdirSync(dest).sort()) {
            if (fileName === 'assets') {
                continue;
            }
            const filePath = path.join(dest, fileName);
            const stat = fs.statSync(filePath);
            const pending = stat.isDirectory()
                ? collectEntries(filePath, fileName).filter((entry) => !entry.isDir)
                : [{ name: fileName, fullPath: filePath, isDir: false }];
            for (const entry of pending) {
                const written = waitEntry(archive);
                archive.file(entry.fullPath, { name: entry.name, date: FIXED_DATE });
                await written;
            }
        }
        void archive.finalize();
        await finished;
    } catch (error) {
        archive.abort();
        throw error;
    }
}

function zipEmptyArchive(outZipPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(outZipPath);
        const archive = archiver('zip', { zlib: { level: 6 }, forceLocalTime: true });
        output.on('close', () => resolve());
        output.on('error', reject);
        archive.on('error', reject);
        archive.pipe(output);
        archive.finalize();
    });
}