import { randomUUID } from 'node:crypto';
import { basename, extname, join } from 'node:path';
import { lstatSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import multer from 'multer';
import type { Request } from 'express';
import { ApiError } from './validation.js';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const generatedName = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|webp|pdf)$/;
const fileKinds: Record<string, { mime: string; extension: string }> = {
  '.png': { mime: 'image/png', extension: 'png' },
  '.jpg': { mime: 'image/jpeg', extension: 'jpg' },
  '.jpeg': { mime: 'image/jpeg', extension: 'jpg' },
  '.webp': { mime: 'image/webp', extension: 'webp' },
  '.pdf': { mime: 'application/pdf', extension: 'pdf' },
};

export const receiveUpload = multer({
  storage: multer.memoryStorage(),
  // One extra byte allows an exactly 10 MB file; the persisted-size check is below.
  limits: { fileSize: MAX_UPLOAD_BYTES + 1, files: 1, fields: 1, parts: 3, fieldSize: 128 },
  fileFilter(_request: Request, file, callback) {
    const rule = fileKinds[extname(file.originalname).toLowerCase()];
    if (!rule || rule.mime !== file.mimetype.toLowerCase()) {
      callback(new ApiError(415, '文件扩展名或 MIME 类型不支持'));
      return;
    }
    callback(null, true);
  },
}).single('file');

function hasSignature(buffer: Buffer, extension: string): boolean {
  if (extension === 'png') return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (extension === 'jpg') return buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (extension === 'webp') return buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  if (extension === 'pdf') return buffer.length >= 8 && /^%PDF-[12]\.[0-9]/.test(buffer.toString('ascii', 0, 8));
  return false;
}

export function isGeneratedFileName(name: string): boolean {
  return generatedName.test(name);
}

export function checkUploadReference(directory: string, url: string | null, kind: 'voucher' | 'contract'): void {
  if (url === null) return;
  const name = url.slice('/uploads/'.length);
  if (!url.startsWith('/uploads/') || !generatedName.test(name)) throw new ApiError(400, '附件必须使用本服务生成的上传地址');
  if (kind === 'voucher' && name.endsWith('.pdf')) throw new ApiError(400, '凭证只支持 PNG、JPEG、WebP 图片');
  try {
    const stat = lstatSync(join(directory, name));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Not a regular upload');
  } catch {
    throw new ApiError(400, '引用的上传文件不存在');
  }
}

function decodedOriginalName(name: string): string {
  const bytes = Buffer.from(name, 'latin1');
  const decoded = bytes.toString('utf8');
  return decoded.includes('\uFFFD') || !Buffer.from(decoded, 'utf8').equals(bytes) ? name : decoded;
}

export async function saveUpload(directory: string, file: Express.Multer.File | undefined, kind: 'voucher' | 'contract') {
  if (!file) throw new ApiError(400, '请选择上传文件');
  if (file.size > MAX_UPLOAD_BYTES) throw new ApiError(413, '单个文件不能超过 10 MB');
  const rule = fileKinds[extname(file.originalname).toLowerCase()];
  if (!rule || rule.mime !== file.mimetype.toLowerCase() || !hasSignature(file.buffer, rule.extension)) {
    throw new ApiError(415, '文件内容与扩展名或 MIME 不匹配');
  }
  if (kind === 'voucher' && rule.extension === 'pdf') throw new ApiError(415, '凭证只支持 PNG、JPEG、WebP 图片');
  const name = `${randomUUID()}.${rule.extension}`;
  mkdirSync(directory, { recursive: true });
  await writeFile(join(directory, name), file.buffer, { flag: 'wx', mode: 0o600 });
  return { url: `/uploads/${name}`, original_name: basename(decodedOriginalName(file.originalname).replace(/\\/g, '/')) };
}
