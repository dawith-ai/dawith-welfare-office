# 양식 자동 작성기 검증 인계

## 현재 상태

- 작업 브랜치: `codex/windows-verification-20261206`
- 기능 커밋: `b5ae8c1` (PDF/HWP 분석 범위와 실제 쓰기 위치 검증), `d3a8a6d` (브라우저 양식함 한국어 OCR 및 반복 표 행)
- Windows Actions: `47663685063` 성공. Chromium 58개 전체, Electron 패키지 시작/폼 회귀, NSIS 설치, 경량 NSIS 설치 검사 통과. URL: https://github.com/dawith-ai/dawith-welfare-office/actions/runs/47663685063
- 로컬 검증: `npm run check`, `npm test` 50개, `npm run test:e2e` 58개, `npm run test:forms-site` 통과.
- 브라우저 테스트에서 searchable PDF의 그려진 표 칸, 이미지 PDF의 한글 OCR `이름` 입력, HWPX 반복 표 2행 × 3열 입력 및 작성본 생성 확인. 입력 문서 POST 없음.

## 남은 검증 경계

- Vercel 프리뷰 배포가 계정의 하루 배포 제한(100회 초과)으로 거절됨. CLI 결과: `api-deployments-free-per-day`; 제한 해제 전에는 `d3a8a6d` 코드의 원격 프리뷰 검증이 안 됨.
- 프로덕션 alias `https://welfare-office.vercel.app`는 이전 Ready 배포를 가리킴. 새 코드를 배포했다고 보고하면 안 됨.
- 자동 페이지 분석은 20쪽으로 제한하며 OCR·표 구조 추정은 원본과 대조가 필요함. 임의 PDF/HWP 전부에서 모든 빈칸을 찾는 보장은 없음.
- 생성 HWPX는 파서 재열기와 셀 텍스트로 검증했으며, 한컴오피스 GUI로 실제 페이지 모양을 검증하지 않음.

## 다음 작업

Vercel 일일 한도가 복구되면 저장소 루트에서 프리뷰 배포 후 같은 브라우저 시나리오를 원격으로 실행한다.

```sh
vercel deploy --yes
PREVIEW_URL="https://preview-host.example"
FORMS_BASE_URL="$PREVIEW_URL" npm run test:forms-site
```

원격 테스트에 실패하면 Vercel 배포 산출물/CSP/worker·OCR 자산 로드 로그를 확인하고 복구한다. Hancom Office 렌더링은 Windows 한컴오피스 실행 환경이 준비되면 HWP/HWPX 출력 검증에 추가한다.
