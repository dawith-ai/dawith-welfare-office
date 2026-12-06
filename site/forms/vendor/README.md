# 브라우저 양식함 라이브러리

이 디렉터리는 정적 브라우저 도구가 필요한 로컬 라이브러리를 배포하기 위해 저장소의 의존성에서 복사한 파일을 포함합니다.

- `pdf.min.mjs`, `pdf.worker.min.mjs`: PDF.js 5.4.624 · Apache-2.0 · `PDFJS-LICENSE`
- `pdf-lib.min.js`: pdf-lib 1.17.1 · MIT · `PDFLIB-LICENSE`
- `jszip.min.js`: JSZip 3.10.2 · MIT · `JSZIP-LICENSE`
- `rhwp/`: rhwp · MIT · 저작권·제3자 고지는 하위 디렉터리의 `LICENSE`, `NOTICE.md`, `THIRD_PARTY_LICENSES.md`

빈 양식 파일은 브라우저에서만 처리하고 IndexedDB에 저장합니다. 입력한 작성 내용은 저장하지 않습니다.
