import react from '@vitejs/plugin-react';
import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  // 기본값: 모든 인터페이스 바인딩(localhost/127.0.0.1 양쪽 접속 가능).
  // 로컬 호스트 요청은 워커가 운영 데이터를 실시간 조회한다 (handler live 분기).
  server: { host: true },
  preview: { host: true },
  plugins: [react(), cloudflare({ configPath: './wrangler.jsonc' })],
});
