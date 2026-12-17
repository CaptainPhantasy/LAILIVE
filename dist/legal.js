// Legal pages: the contents list stays open on wider screens and folds on phones, and the
// section being read is marked in the contents. Works without this script: the list is
// simply open and every link still jumps to its section.
(() => {
  const toc = document.querySelector('.legal-toc');
  if (!toc) return;
  const phone = window.matchMedia('(max-width: 720px)');
  const fit = () => { toc.open = !phone.matches; };
  fit();
  phone.addEventListener('change', fit);
  // On a phone, choosing a section folds the list first, then scrolls, so the fold does not
  // move the section out from under the jump.
  toc.addEventListener('click', event => {
    const link = event.target.closest('a[href^="#"]');
    if (!phone.matches || !link) return;
    const target = document.getElementById(link.getAttribute('href').slice(1));
    if (!target) return;
    event.preventDefault();
    toc.open = false;
    history.pushState(null, '', link.getAttribute('href'));
    target.scrollIntoView({ block: 'start' });
  });

  const links = new Map([...toc.querySelectorAll('a[href^="#"]')].map(link => [link.getAttribute('href').slice(1), link]));
  if (!('IntersectionObserver' in window) || !links.size) return;
  const mark = id => links.forEach((link, key) => link.setAttribute('aria-current', key === id ? 'true' : 'false'));
  const observer = new IntersectionObserver(entries => {
    const seen = entries.filter(entry => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    if (seen) mark(seen.target.id);
  }, { rootMargin: '0px 0px -70% 0px' });
  links.forEach((_, id) => { const section = document.getElementById(id); if (section) observer.observe(section); });
})();
