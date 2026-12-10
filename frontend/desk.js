import './reporting.js';
import { renderBulletin } from './bulletin.js';
const draft = document.querySelector('#draft');
const article = document.querySelector('#published');
draft.value = localStorage.getItem('field-bulletin') ?? '<p>北岭步道开放</p>';
renderBulletin(article, draft.value);
document.querySelector('#save').addEventListener('click', () => {
  localStorage.setItem('field-bulletin', draft.value);
  renderBulletin(article, draft.value);
});
