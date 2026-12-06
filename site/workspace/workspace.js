const PROFILE_KEY = 'dawith-tools-profile-v1';
const TEMPLATE_DB = 'dawith-form-library';
const TEMPLATE_STORE = 'templates';
const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));

function readProfile() {
  try {
    const value = JSON.parse(localStorage.getItem(PROFILE_KEY) || '{}');
    return { organization: String(value.organization || ''), manager: String(value.manager || '') };
  } catch {
    return { organization: '', manager: '' };
  }
}

function loadProfile() {
  const profile = readProfile();
  $('#organizationInput').value = profile.organization;
  $('#managerInput').value = profile.manager;
}

$('#profileForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const profile = {
    organization: $('#organizationInput').value.trim(),
    manager: $('#managerInput').value.trim(),
  };
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
    $('#profileStatus').textContent = '다음 양식 작성부터 적용됩니다';
  } catch {
    $('#profileStatus').textContent = '브라우저 저장 공간을 사용할 수 없습니다';
  }
});

function openTemplateDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(TEMPLATE_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(TEMPLATE_STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('양식함을 열지 못했습니다.'));
  });
}

async function readTemplates() {
  const database = await openTemplateDatabase();
  return new Promise((resolve, reject) => {
    const request = database.transaction(TEMPLATE_STORE, 'readonly').objectStore(TEMPLATE_STORE).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error || new Error('저장한 양식을 불러오지 못했습니다.'));
  }).finally(() => database.close());
}

function renderTemplates(items) {
  const target = $('#savedTemplates');
  if (!items.length) {
    target.innerHTML = '<p class="muted-message">아직 저장한 양식이 없습니다. <a href="../forms/?tool=register">첫 양식 등록하기</a></p>';
    return;
  }
  target.innerHTML = items
    .sort((left, right) => (right.createdAt || 0) - (left.createdAt || 0))
    .slice(0, 9)
    .map((item) => `<a class="saved-item" href="../forms/?template=${encodeURIComponent(item.id)}"><span class="saved-type ${item.format === 'pdf' ? 'pdf' : ''}">${escapeHtml(item.format?.toUpperCase() || 'HWPX')}</span><span><b>${escapeHtml(item.fileName)}</b><small>${escapeHtml(item.institution || '기관 미지정')} · ${item.fields?.length || 0}개 항목</small></span><span class="saved-arrow" aria-hidden="true">→</span></a>`)
    .join('');
}

async function loadTemplates() {
  try {
    renderTemplates(await readTemplates());
  } catch {
    $('#savedTemplates').innerHTML = '<p class="muted-message">브라우저 저장소를 사용할 수 없습니다. 일반 창에서 다시 열어 주세요.</p>';
  }
}

function filterTools() {
  const query = $('#toolSearch').value.trim().toLocaleLowerCase('ko');
  let visible = 0;
  for (const card of document.querySelectorAll('.launch-card')) {
    const haystack = `${card.dataset.search} ${card.textContent}`.toLocaleLowerCase('ko');
    const matches = !query || haystack.includes(query);
    card.hidden = !matches;
    if (matches) visible += 1;
  }
  $('#noToolResults').hidden = visible > 0;
}

loadProfile();
loadTemplates();
$('#toolSearch').addEventListener('input', filterTools);
