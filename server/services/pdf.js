'use strict';

// 简历文件解析：PDF 文本层提取。
//
// 兼容性说明（这是踩过的坑）：pdf-parse 的 2.x 与 1.x API 完全不同，
// 且 2.x 声明 engines 为 ">=20.16.0 <21 || >=22.3.0"，在 Node 20.12 这类版本上
// 连 require 都会抛错。因为它只在简历解析这一条链路上用到，这里做三件事：
//   1. 延迟加载：模块加载失败不影响服务启动与其它接口；
//   2. 运行时适配：2.x 用 PDFParse 类，1.x 直接调用函数；
//   3. 依赖锁定 1.x，保证 Node 18/20/22 都能装上并跑通。

const { badRequest, unavailable } = require('../lib/errors');

const MAX_PAGES = 30;

let cachedModule = null;

function loadPdfModule() {
  if (cachedModule) return cachedModule;
  try {
    // eslint-disable-next-line global-require
    cachedModule = require('pdf-parse');
    return cachedModule;
  } catch (err) {
    throw unavailable(`PDF 解析组件不可用（${err.message}），请检查依赖安装或 Node 版本`);
  }
}

function assertPageCount(pageCount) {
  if (typeof pageCount === 'number' && pageCount > MAX_PAGES) {
    throw badRequest(`PDF 页数过多（${pageCount} 页），请上传 ${MAX_PAGES} 页以内的简历`);
  }
}

function normalizeText(raw) {
  return String(raw || '').replace(/\r\n/g, '\n').trim();
}

const NO_TEXT_LAYER_MESSAGE =
  '这份 PDF 没有可提取的文字层，可能是扫描件或截图导出的 PDF。' +
  '请改用由 Word / WPS 直接导出、能在阅读器里选中复制文字的简历。';

// pdf-parse 2.x：new PDFParse({ data }) -> getText()
async function extractWithV2(PDFParse, buffer) {
  let parser;
  try {
    parser = new PDFParse({ data: buffer });
    const result = await parser.getText();
    const pageCount = Array.isArray(result?.pages) ? result.pages.length : null;
    assertPageCount(pageCount);

    const text = normalizeText(result?.text);
    if (!text) throw badRequest(NO_TEXT_LAYER_MESSAGE);
    return { text, pageCount };
  } finally {
    if (parser && typeof parser.destroy === 'function') {
      try {
        await parser.destroy();
      } catch (_) {
        /* 清理失败不影响主流程 */
      }
    }
  }
}

// pdf-parse 1.x：pdf(buffer) -> { text, numpages }
async function extractWithV1(pdf, buffer) {
  const result = await pdf(buffer);
  const pageCount = typeof result?.numpages === 'number' ? result.numpages : null;
  assertPageCount(pageCount);

  const text = normalizeText(result?.text);
  if (!text) throw badRequest(NO_TEXT_LAYER_MESSAGE);
  return { text, pageCount };
}

async function extractPdfText(buffer) {
  const mod = loadPdfModule();

  try {
    if (mod && typeof mod.PDFParse === 'function') {
      return await extractWithV2(mod.PDFParse, buffer);
    }
    if (typeof mod === 'function') {
      return await extractWithV1(mod, buffer);
    }
    throw unavailable('PDF 解析组件版本不受支持，请重新安装依赖');
  } catch (err) {
    if (err && (err.code === 'BAD_REQUEST' || err.code === 'DEPENDENCY_UNAVAILABLE')) throw err;
    throw badRequest('PDF 解析失败，文件可能已损坏或加密，请更换文件后重试');
  }
}

module.exports = { extractPdfText, MAX_PAGES };
