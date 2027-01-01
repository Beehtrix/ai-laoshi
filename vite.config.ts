import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base:'./',
  publicDir:'public',
  plugins:[react()],
  server:{host:'127.0.0.1',fs:{deny:['.env','.env.*','*.{crt,pem}','**/.git/**','**/.tmp/**']}},
  preview:{host:'127.0.0.1'},
  worker:{format:'es'},
  build:{sourcemap:false,target:'es2022',chunkSizeWarningLimit:1500,
    rollupOptions:{output:{manualChunks(id){
      if(['/react/','/react-dom/','/scheduler/'].some(name=>id.includes('node_modules'+name)))return 'vendor';
    }}}},
});
