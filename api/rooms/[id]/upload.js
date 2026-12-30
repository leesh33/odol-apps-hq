'use strict';

const {
  ApiError,
  sendJson,
  readBody,
  readRawBody,
  withApi,
  getRoom,
  resolveRoomViewer,
  mediaType,
  mediaKind,
  mediaExt,
  rejectVideo,
  safeFilename,
  newMediaFile,
  mediaPath,
  signedUpload,
  storagePut,
  MEDIA_MAX_BYTES,
} = require('../../_lib');

function attachmentOf(room, file, name, type, size) {
  return {
    id: file,
    path: mediaPath(room.id, file),
    name,
    type,
    kind: mediaKind(type),
    size,
    url: `/api/rooms/${room.id}/media?a=${encodeURIComponent(file)}`,
  };
}

module.exports = withApi(async (req, res) => {
  if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed');
  const room = await getRoom(req.query.id);
  await resolveRoomViewer(req, room);

  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();

  // 1) application/json — 업로드 티켓. 큰 사진은 이 URL로 스토리지에 직접 올린다.
  //    영상(video/* MIME·영상 확장자)은 티켓 발급 전에 400으로 막는다(2026-12-30).
  if (contentType === 'application/json') {
    const body = readBody(req);
    const requestedName = body.filename || body.name;
    rejectVideo({ type: body.content_type || body.type, filename: requestedName });
    const requestedType = mediaType(body.content_type || body.type);
    if (!requestedType) throw new ApiError(400, 'unsupported_type', '사진 파일만 올릴 수 있습니다.');
    const name = safeFilename(requestedName, `file.${mediaExt(requestedType)}`);
    const size = Number(body.size) || 0;
    if (size > MEDIA_MAX_BYTES) throw new ApiError(413, 'too_large', '파일이 너무 큽니다.');

    const file = newMediaFile(requestedType);
    const ticket = await signedUpload(mediaPath(room.id, file));
    return sendJson(res, 201, {
      ok: true,
      upload: {
        path: mediaPath(room.id, file),
        url: ticket.url,
        method: 'PUT',
        headers: { 'Content-Type': requestedType },
        expires_in: ticket.expiresIn,
        max_bytes: MEDIA_MAX_BYTES,
      },
      attachment: attachmentOf(room, file, name, requestedType, size),
    });
  }

  // 2) 파일 바이트를 그대로 보내는 한 번 업로드 (Vercel 본문 한도 이내, 작은 사진용)
  const requestedName = req.query.filename || req.headers['x-filename'];
  rejectVideo({ type: contentType, filename: requestedName });
  const type = mediaType(contentType);
  if (!type) {
    throw new ApiError(400, 'unsupported_type', 'Content-Type이 사진(image/*)이어야 합니다.');
  }
  const raw = await readRawBody(req, MEDIA_MAX_BYTES);
  if (!raw || !raw.length) throw new ApiError(400, 'empty_file', '파일 내용이 비어 있습니다.');
  if (raw.length > MEDIA_MAX_BYTES) throw new ApiError(413, 'too_large', '파일이 너무 큽니다.');

  const name = safeFilename(requestedName, `file.${mediaExt(type)}`);
  const file = newMediaFile(type);
  await storagePut(mediaPath(room.id, file), raw, type);

  return sendJson(res, 201, {
    ok: true,
    attachment: attachmentOf(room, file, name, type, raw.length),
  });
});
