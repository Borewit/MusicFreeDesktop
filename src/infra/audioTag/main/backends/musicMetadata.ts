import { realpath } from 'fs/promises';
import path from 'path';
import type { IAudioTagWriter } from '@appTypes/infra/audioTag';
import type { TagPatch } from 'music-metadata/node';

/** 可写入标签的格式（.m4s 为 DASH 分段，不是完整文件） */
const WRITABLE_EXTS = new Set([
    '.mp3',
    '.flac',
    '.m4a',
    '.mp4',
    '.aac',
    '.ogg',
    '.opus',
    '.wav',
    '.wma',
    '.ape',
]);

// 同一文件的原子写入需要串行执行，以免覆盖尚未读到的编辑。
const pendingWrites = new Map<string, Promise<void>>();

async function writePatch(filePath: string, ext: string, patch: TagPatch): Promise<void> {
    const { MediaFile, parseFile, updateFile } = await import('music-metadata/node');
    if (ext === '.mp3' || ext === '.aac' || ext === '.wav') {
        const { tagTypes } = (await parseFile(filePath, { skipCovers: true })).format;

        // MPEG 文件中的 APEv2 优先于 ID3v2，新写入的标签可能不会被读到。
        if (ext !== '.wav' && tagTypes.includes('APEv2')) {
            throw new Error('Editing MPEG audio with APEv2 tags is unsupported');
        }

        if (tagTypes.includes('ID3v2.2') || tagTypes.includes('ID3v2.3')) {
            // 旧版 ID3 整体升级为 ID3v2.4：读出全部通用标签（含原有封面），叠加本次修改后保存。
            const file = await MediaFile.open(filePath);
            Object.assign(file.metadata.common, patch);
            await file.save({ replaceId3: true });
            return;
        }
    }

    await updateFile(filePath, patch);
}

/** 基于 music-metadata updateFile：读取、重建标签区段、原子替换文件 */
const musicMetadataBackend: IAudioTagWriter = {
    canWrite(filePath) {
        return WRITABLE_EXTS.has(path.extname(filePath).toLowerCase());
    },

    async write(filePath, tags) {
        const patch: TagPatch = {};

        if (tags.title !== undefined) patch.title = tags.title ?? null;
        if (tags.artist !== undefined) {
            patch.artist = tags.artist ?? null;
            // 多值歌手列表与 artist 分开存储，一并清除，以免留下与新值不一致的旧列表。
            patch.artists = null;
        }
        if (tags.album !== undefined) patch.album = tags.album ?? null;

        if (tags.cover) {
            patch.picture = [
                {
                    format: tags.cover.mimeType,
                    data: tags.cover.data,
                    type: 'Cover (front)',
                },
            ];
        }

        if (Object.keys(patch).length === 0) return;

        const ext = path.extname(filePath).toLowerCase();
        const target = await realpath(filePath);
        const previous = pendingWrites.get(target) ?? Promise.resolve();
        const write = previous
            .catch((): undefined => undefined)
            .then(() => writePatch(target, ext, patch));
        pendingWrites.set(target, write);
        try {
            await write;
        } finally {
            if (pendingWrites.get(target) === write) pendingWrites.delete(target);
        }
    },
};

export default musicMetadataBackend;
