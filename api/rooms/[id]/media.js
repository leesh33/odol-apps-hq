'use strict';

const {
  ApiError,
  withApi,
  getRoom,
  resolveRoomViewer,
  safeMediaPath,
  safeFilename,
  mediaPath,
  signedDownload,
} = require('../../_lib');

/**
 * 첨부 파일·비서 사진 내려주기 — 방 권한(사람 토큰/초대 링크 또는 비서 열쇠)을 확인한 뒤
 * Supabase Storage의 짧은 서명 URL로 넘긴다. 이미지·영상 플레이어가 그대로 쓸 수 있다.
 *   /api/rooms/{roomId}/media?a=<uuid.ext>|avatars/<비서 id>-<버전>.png[&dl=<저장할 이름>][&token=<방 열쇠> | ?key=<비서 열쇠>]
 */
module.exports = withApi(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new ApiError(405, 'method_not_allowed');
  const room = await getRoom(req.query.id);
  await resolveRoomViewer(req, room);

  const file = safeMediaPath(req.query.a);
  if (!file) throw new ApiError(400, 'invalid_file', '파일 이름이 올바르지 않습니다.');

  const download = req.query.dl === undefined || req.query.dl === null ? '' : String(req.query.dl);
  const downloadName = download && download !== '1' ? safeFilename(download, file) : (download === '1' ? file : '');
  const url = await signedDownload(mediaPath(room.id, file), 7200, downloadName);
  if (!url) throw new ApiError(404, 'file_not_found', '첨부 파일을 찾지 못했습니다.');

  res.statusCode = 302;
  res.setHeader('Location', url);
  res.setHeader('Cache-Control', 'private, max-age=600');
  res.end();
});
