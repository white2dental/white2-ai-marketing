/** GET·POST /api/youtube-upload — 합성 시험 영상 1개의 비공개 업로드·재조회(admin 이상, 기본 잠김). 처리부: netlify/lib/youtube/upload.ts */
import { handleUpload } from '../lib/youtube/upload.ts';
import { uploadStore } from '../lib/youtube/upload-store.ts';

export default (req: Request): Promise<Response> => handleUpload(req, { store: uploadStore() });

export const config = {
  path: '/api/youtube-upload',
  method: ['GET', 'POST'],
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'], action: 'rate_limit' },
};
