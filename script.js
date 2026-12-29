(() => {
  const $ = (id) => document.getElementById(id);
  const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
  const voiceSelect = $('voiceSelect');
  const speedSelect = $('speedSelect');
  const status = $('readerStatus');
  const listenToggle = $('listenToggle');
  const listenLabel = $('listenLabel');
  const listenSymbol = $('listenSymbol');
  const WORDS_PER_MINUTE = 145;

  let voices = [];
  let queue = [];
  let currentIndex = 0;
  let currentWordOffset = 0;
  let currentUtterance = null;
  let utteranceStartedAt = 0;
  let pausedAt = 0;
  let pausedDuration = 0;
  let isStopped = true;
  let isPaused = false;
  let finished = false;
  let activeBlock = null;
  let fontScale = 1;
  let paragraphDurations = [];
  let totalDuration = 0;
  let pageProgressRaf = 0;

  const setStatus = (message) => { if (status) status.textContent = message; };
  const currentRate = () => Number(speedSelect?.value || 1);

  function cleanText(node) {
    return (node?.innerText || '')
      .replace(/[✦✧◉♧⌂↗↘↓↑]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // One speech unit per paragraph/card/row: the page advances by meaningful blocks,
  // never by individual lines or words.
  function collectPresentation() {
    const selectors = [
      'h1', 'h2', 'h3', 'p', '.fact-stack > div', '.function-card', '.example-card',
      '.comparison-table tbody tr', '.steps li', '.vocab-grid > div', '.recap-points p', '.quiz-card h3'
    ].join(',');
    const nodes = [...document.querySelectorAll(`main [data-speech-section]:not(#sources) ${selectors}`)];
    const seen = new Set();
    const items = [];

    for (const node of nodes) {
      if (node.closest('#sources')) continue;
      if (node.matches('.source-note,.tiny-note,.table-caption,.poster-preview,.source-disclaimer')) continue;
      if (node.matches('p') && node.closest('.function-card,.example-card,.fact-stack,.quiz-card')) continue;
      if (node.matches('h3') && node.closest('.function-card,.example-card,.quiz-card')) continue;
      if (node.matches('h2') && node.closest('.section-heading') && node.parentElement?.closest('.section-heading') !== node.parentElement) continue;
      if (node.matches('p') && node.closest('.quiz-card')) continue;
      if (node.closest('.quiz-card') && !node.matches('h3')) continue;
      if (node.closest('.comparison-table thead')) continue;
      if (seen.has(node)) continue;
      seen.add(node);

      const text = cleanText(node);
      if (text.length < 3) continue;
      const section = node.closest('[data-speech-section]');
      const sectionTitle = section?.querySelector('h1,h2')?.innerText?.replace(/\s+/g, ' ').trim() || 'Présentation';
      items.push({ node, text, title: sectionTitle });
    }
    return items;
  }

  function estimateDuration(text, rate = currentRate()) {
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    return Math.max(1.8, words / (WORDS_PER_MINUTE / 60 * rate));
  }

  function rebuildTimeline() {
    let cursor = 0;
    paragraphDurations = queue.map(item => {
      const duration = estimateDuration(item.text);
      const part = { start: cursor, end: cursor + duration, duration };
      cursor += duration;
      return part;
    });
    totalDuration = cursor;
  }

  function fillVoices() {
    if (!synth || !voiceSelect) return;
    const previous = voiceSelect.value;
    voices = synth.getVoices();
    const french = voices.filter(voice => /^fr([_-]|$)/i.test(voice.lang));
    voiceSelect.innerHTML = '';
    if (!french.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = 'Voix par défaut';
      voiceSelect.appendChild(option);
      $('readerHint').textContent = 'Aucune voix française n’a été détectée. Vérifie les voix installées dans les paramètres de ton appareil.';
      return;
    }
    french.forEach((voice, index) => {
      const option = document.createElement('option');
      option.value = voice.name;
      option.textContent = `${voice.name} · ${voice.lang}`;
      voiceSelect.appendChild(option);
      if (voice.name === previous || (!previous && index === 0)) option.selected = true;
    });
    $('readerHint').textContent = 'Choisis une voix française et adapte la vitesse depuis ces réglages.';
  }

  function selectedVoice() {
    return voices.find(voice => voice.name === voiceSelect?.value)
      || voices.find(voice => /^fr([_-]|$)/i.test(voice.lang))
      || null;
  }

  function setToolbarState(mode) {
    if (!listenToggle) return;
    if (mode === 'speaking') {
      listenSymbol.textContent = 'Ⅱ';
      listenLabel.textContent = 'Mettre en pause';
      listenToggle.classList.add('is-playing');
      listenToggle.setAttribute('aria-label', 'Mettre en pause la présentation');
    } else if (mode === 'paused') {
      listenSymbol.textContent = '▶';
      listenLabel.textContent = 'Reprendre';
      listenToggle.classList.remove('is-playing');
      listenToggle.setAttribute('aria-label', 'Reprendre la présentation');
    } else {
      listenSymbol.textContent = '▶';
      listenLabel.textContent = 'Écouter la présentation';
      listenToggle.classList.remove('is-playing');
      listenToggle.setAttribute('aria-label', 'Écouter toute la présentation');
    }
  }

  function clearActiveBlock() {
    if (activeBlock) activeBlock.classList.remove('is-speaking');
    activeBlock = null;
  }

  function activateBlock(node) {
    clearActiveBlock();
    activeBlock = node;
    if (!node) return;
    node.classList.add('is-speaking');
    // Scroll once per paragraph/card so the speaker remains the focus of the presentation.
    node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  }

  function itemWordCount(text) { return text.trim().split(/\s+/).filter(Boolean).length; }

  function speakCurrent() {
    if (!synth || isStopped || currentIndex >= queue.length) {
      finishPresentation();
      return;
    }
    const item = queue[currentIndex];
    const words = item.text.trim().split(/\s+/);
    const startWord = Math.min(currentWordOffset, Math.max(0, words.length - 1));
    const remainingText = words.slice(startWord).join(' ');
    if (!remainingText) { advanceParagraph(); return; }

    activateBlock(item.node);
    const sectionNumber = [...new Set(queue.map(entry => entry.title))].indexOf(item.title) + 1;
    setStatus(`Lecture guidée · ${item.title}`);
    setToolbarState('speaking');
    isPaused = false;
    pausedDuration = 0;
    utteranceStartedAt = Date.now();

    const utterance = new SpeechSynthesisUtterance(remainingText);
    currentUtterance = utterance;
    utterance.lang = 'fr-FR';
    utterance.rate = currentRate();
    utterance.pitch = 1;
    const voice = selectedVoice();
    if (voice) utterance.voice = voice;

    utterance.onend = () => {
      if (currentUtterance !== utterance || isStopped) return;
      currentWordOffset = 0;
      currentIndex += 1;
      if (currentIndex >= queue.length) finishPresentation();
      else speakCurrent();
    };
    utterance.onerror = (event) => {
      if (currentUtterance !== utterance || isStopped) return;
      if (event.error !== 'canceled' && event.error !== 'interrupted') {
        setStatus('Lecture indisponible. Essaie une autre voix ou un autre navigateur.');
        setToolbarState('idle');
      }
    };
    synth.speak(utterance);
  }

  function startPresentation() {
    if (!synth) {
      setStatus('La lecture vocale n’est pas prise en charge par ce navigateur.');
      return;
    }
    synth.cancel();
    queue = collectPresentation();
    currentIndex = 0;
    currentWordOffset = 0;
    isStopped = false;
    isPaused = false;
    finished = false;
    clearActiveBlock();
    rebuildTimeline();
    if (!queue.length) {
      setStatus('Aucun contenu à lire.');
      return;
    }
    speakCurrent();
  }

  function pausePresentation() {
    if (!synth || !synth.speaking || synth.paused) return;
    synth.pause();
    pausedAt = Date.now();
    isPaused = true;
    setStatus('Présentation en pause');
    setToolbarState('paused');
  }

  function resumePresentation() {
    if (!synth || !synth.paused) return;
    synth.resume();
    if (pausedAt) pausedDuration += Date.now() - pausedAt;
    pausedAt = 0;
    isPaused = false;
    setStatus(`Lecture guidée · ${queue[currentIndex]?.title || 'Présentation'}`);
    setToolbarState('speaking');
  }

  function stopPresentation() {
    if (synth) synth.cancel();
    isStopped = true;
    isPaused = false;
    finished = false;
    currentUtterance = null;
    currentIndex = 0;
    currentWordOffset = 0;
    pausedAt = 0;
    pausedDuration = 0;
    clearActiveBlock();
    setStatus('Lecture arrêtée');
    setToolbarState('idle');
  }

  function finishPresentation() {
    isStopped = true;
    isPaused = false;
    finished = true;
    currentUtterance = null;
    clearActiveBlock();
    setStatus('Présentation terminée ✓');
    setToolbarState('idle');
  }

  function currentEstimatedTime() {
    if (!paragraphDurations.length || currentIndex >= paragraphDurations.length) return totalDuration;
    const current = paragraphDurations[currentIndex];
    let elapsed = 0;
    if (utteranceStartedAt) {
      const end = isPaused && pausedAt ? pausedAt : Date.now();
      elapsed = Math.max(0, (end - utteranceStartedAt - pausedDuration) / 1000);
    }
    const originalWords = itemWordCount(queue[currentIndex]?.text || '');
    const wordTime = estimateDuration(queue[currentIndex]?.text || '');
    const offsetTime = originalWords ? wordTime * currentWordOffset / originalWords : 0;
    return Math.max(0, Math.min(totalDuration, current.start + offsetTime + elapsed));
  }

  function seekBy(seconds) {
    if (!queue.length) return;
    if (isStopped && !finished) return;
    const wasPaused = isPaused;
    const target = Math.max(0, Math.min(totalDuration, currentEstimatedTime() + seconds));
    let index = paragraphDurations.findIndex(part => target >= part.start && target < part.end);
    if (index < 0) index = target >= totalDuration ? queue.length - 1 : 0;
    const part = paragraphDurations[index];
    const fraction = part.duration > 0 ? Math.max(0, Math.min(0.98, (target - part.start) / part.duration)) : 0;
    const words = itemWordCount(queue[index].text);
    currentIndex = index;
    currentWordOffset = Math.floor(words * fraction);
    if (synth) synth.cancel();
    isStopped = false;
    isPaused = false;
    finished = false;
    pausedAt = 0;
    pausedDuration = 0;
    currentUtterance = null;
    if (target >= totalDuration - 0.05) {
      finishPresentation();
      return;
    }
    speakCurrent();
    if (wasPaused) {
      // Keep the requested position ready without continuing playback.
      window.setTimeout(pausePresentation, 100);
    }
  }

  listenToggle?.addEventListener('click', () => {
    if (isPaused || synth?.paused) resumePresentation();
    else if (synth?.speaking) pausePresentation();
    else startPresentation();
  });
  $('back10')?.addEventListener('click', () => seekBy(-10));
  $('forward10')?.addEventListener('click', () => seekBy(10));
  $('stopReading')?.addEventListener('click', stopPresentation);

  // Keyboard arrows also jump through the estimated spoken timeline.
  window.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const tag = event.target?.tagName?.toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag) || event.target?.isContentEditable) return;
    if (queue.length && (!isStopped || finished) && event.key === 'ArrowLeft') { event.preventDefault(); seekBy(-10); }
    if (queue.length && (!isStopped || finished) && event.key === 'ArrowRight') { event.preventDefault(); seekBy(10); }
    if (event.code === 'Space' && !['button', 'a'].includes(tag)) {
      event.preventDefault();
      if (isPaused || synth?.paused) resumePresentation();
      else if (synth?.speaking) pausePresentation();
      else startPresentation();
    }
  });

  if (synth) {
    fillVoices();
    if (typeof synth.onvoiceschanged !== 'undefined') synth.onvoiceschanged = fillVoices;
  } else {
    setStatus('Synthèse vocale non disponible');
    if ($('readerHint')) $('readerHint').textContent = 'Essaie avec une version récente de Chrome, Edge ou Safari.';
  }

  // Changing the voice or the speed applies immediately from the current estimated position.
  voiceSelect?.addEventListener('change', () => {
    if (synth?.speaking && !isStopped) seekBy(0);
  });
  speedSelect?.addEventListener('change', () => {
    if (queue.length) rebuildTimeline();
    if (synth?.speaking && !isStopped) seekBy(0);
  });

  // Accessibility controls live in the top toolbar instead of floating over the lesson.
  $('fontUp')?.addEventListener('click', () => {
    fontScale = Math.min(1.35, fontScale + .05);
    document.documentElement.style.setProperty('--body-scale', fontScale);
  });
  $('fontDown')?.addEventListener('click', () => {
    fontScale = Math.max(.9, fontScale - .05);
    document.documentElement.style.setProperty('--body-scale', fontScale);
  });
  $('contrastToggle')?.addEventListener('click', () => document.documentElement.classList.toggle('contrast-mode'));

  // Reading progress for the page.
  function updatePageProgress() {
    const doc = document.documentElement;
    const max = doc.scrollHeight - doc.clientHeight;
    $('readingProgress').style.width = `${max > 0 ? (doc.scrollTop / max) * 100 : 0}%`;
    pageProgressRaf = 0;
  }
  window.addEventListener('scroll', () => {
    if (!pageProgressRaf) pageProgressRaf = requestAnimationFrame(updatePageProgress);
  }, { passive: true });
  updatePageProgress();

  // Gentle entrance animations, with a reduced-motion fallback.
  const revealTargets = document.querySelectorAll('.function-card,.example-card,.definition-main,.definition-side,.illustration-panel,.recap-card,.quiz-card,.vocab-grid > div,.analysis-art');
  revealTargets.forEach(target => target.classList.add('reveal'));
  if ('IntersectionObserver' in window && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const observer = new IntersectionObserver((entries, obs) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          obs.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12 });
    revealTargets.forEach(target => observer.observe(target));
  } else revealTargets.forEach(target => target.classList.add('is-visible'));

  // Mini-quiz.
  const quizCards = [...document.querySelectorAll('.quiz-card')];
  function updateScore() {
    const correct = quizCards.filter(card => card.dataset.correct === 'true').length;
    $('quizScore').textContent = `${correct} / ${quizCards.length} bonne(s) réponse(s)`;
  }
  quizCards.forEach(card => {
    const answer = card.dataset.answer;
    const feedback = card.querySelector('.feedback');
    card.querySelectorAll('.choice').forEach((button, index) => {
      button.addEventListener('click', () => {
        card.querySelectorAll('.choice').forEach(choice => choice.classList.remove('correct', 'wrong'));
        const chosen = ['a', 'b', 'c'][index];
        const correct = chosen === answer;
        card.dataset.correct = String(correct);
        button.classList.add(correct ? 'correct' : 'wrong');
        if (!correct) card.querySelectorAll('.choice')[['a', 'b', 'c'].indexOf(answer)].classList.add('correct');
        feedback.textContent = correct ? '✓ Exact ! Bien joué.' : '↗ Pas tout à fait. La réponse correcte est indiquée en vert.';
        feedback.style.color = correct ? '#2f8153' : '#ad5c4e';
        updateScore();
      });
    });
  });
})();
