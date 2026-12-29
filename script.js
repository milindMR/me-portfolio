(() => {
  'use strict';

  /**
   * Smooth scroll-driven PNG sequence player rendered onto a fixed background canvas.
   * Maps total document scroll progress [0..1] to frame [0..frameCount-1] with
   * priority preloading, off-thread decoding, LRU ImageBitmap caching, and damping.
   */
  class ScrollFrameSequence {
    /**
     * @param {Object} options
     * @param {HTMLCanvasElement} options.canvas
     * @param {HTMLElement|null} [options.scrim]
     * @param {string} options.folderPath
     * @param {number} options.frameCount
     * @param {string} [options.framePrefix='frame_']
     * @param {string} [options.frameExtension='.png']
     * @param {number} [options.padLength=4]
     * @param {number} [options.damping=12]
     * @param {number} [options.maxBitmapCache=80]
     * @param {number} [options.concurrency=6]
     */
    constructor(options) {
      this.canvas = options.canvas;
      this.scrim = options.scrim || null;
      this.ctx = this.canvas.getContext('2d', { alpha: false });
      this.folderPath = options.folderPath.replace(/\/+$/, '');
      this.frameCount = options.frameCount;
      this.framePrefix = options.framePrefix ?? 'frame_';
      this.frameExtension = options.frameExtension ?? '.png';
      this.padLength = options.padLength ?? 4;
      this.damping = options.damping ?? 12;
      this.maxBitmapCache = options.maxBitmapCache ?? 80;
      this.concurrency = options.concurrency ?? 6;

      this.images = new Array(this.frameCount).fill(null);
      this.imageStates = new Array(this.frameCount).fill('idle');
      this.bitmaps = new Map();
      this.bitmapPending = new Set();
      this.bitmapDisabled = typeof createImageBitmap !== 'function';

      this.loadQueue = [];
      this.queuedSet = new Set();
      this.activeLoads = 0;

      this.currentFrame = 0;
      this.targetFrame = 0;
      this.lastDrawnFrame = -1;
      this.needsRedraw = true;

      this.cssWidth = 0;
      this.cssHeight = 0;
      this.dpr = 1;

      this.rafId = 0;
      this.lastTimestamp = 0;
      this.destroyed = false;

      this.reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.prefersReducedMotion = this.reducedMotionQuery.matches;

      this._onScroll = this._onScroll.bind(this);
      this._onResize = this._onResize.bind(this);
      this._onMotionChange = this._onMotionChange.bind(this);
      this._tick = this._tick.bind(this);

      this._init();
    }

    _init() {
      this._updateCanvasSize();
      this._updateTargetFromScroll();
      this.currentFrame = this.targetFrame;

      window.addEventListener('scroll', this._onScroll, { passive: true });
      window.addEventListener('resize', this._onResize, { passive: true });
      if (typeof this.reducedMotionQuery.addEventListener === 'function') {
        this.reducedMotionQuery.addEventListener('change', this._onMotionChange);
      }

      if (typeof ResizeObserver === 'function') {
        this.resizeObserver = new ResizeObserver(this._onResize);
        this.resizeObserver.observe(document.documentElement);
      }

      const startIndex = Math.round(this.targetFrame);
      this._loadFrameDirect(startIndex);
      this._buildPreloadQueue(startIndex);
      this._pumpQueue();
      this._scheduleRender();
    }

    _frameUrl(index) {
      const num = String(index + 1).padStart(this.padLength, '0');
      return `${this.folderPath}/${this.framePrefix}${num}${this.frameExtension}`;
    }

    _buildPreloadQueue(anchorIndex) {
      const added = new Set([anchorIndex]);
      const push = (idx) => {
        if (idx >= 0 && idx < this.frameCount && !added.has(idx)) {
          added.add(idx);
          this.loadQueue.push(idx);
          this.queuedSet.add(idx);
        }
      };

      for (let offset = 1; offset <= 16; offset++) {
        push(anchorIndex + offset);
        push(anchorIndex - offset);
      }

      for (const stride of [8, 4, 2, 1]) {
        for (let i = 0; i < this.frameCount; i += stride) {
          push(i);
        }
      }
    }

    _prioritizeAround(centerIndex) {
      for (let offset = 12; offset >= 0; offset--) {
        for (const idx of [centerIndex + offset, centerIndex - offset]) {
          if (idx < 0 || idx >= this.frameCount) continue;
          if (this.imageStates[idx] !== 'idle') continue;
          if (this.queuedSet.has(idx)) {
            const pos = this.loadQueue.indexOf(idx);
            if (pos > 0) {
              this.loadQueue.splice(pos, 1);
              this.loadQueue.unshift(idx);
            }
          } else {
            this.loadQueue.unshift(idx);
            this.queuedSet.add(idx);
          }
        }
      }
      this._pumpQueue();
    }

    _pumpQueue() {
      if (this.destroyed) return;
      while (this.activeLoads < this.concurrency && this.loadQueue.length > 0) {
        const idx = this.loadQueue.shift();
        this.queuedSet.delete(idx);
        if (this.imageStates[idx] !== 'idle') continue;
        this._loadFrameDirect(idx);
      }
    }

    _loadFrameDirect(index) {
      if (this.destroyed || this.imageStates[index] !== 'idle') return;
      this.imageStates[index] = 'loading';
      this.activeLoads++;

      const img = new Image();
      img.decoding = 'async';
      this.images[index] = img;

      const finish = () => {
        this.activeLoads = Math.max(0, this.activeLoads - 1);
        this._pumpQueue();
      };

      img.onload = async () => {
        try {
          if (typeof img.decode === 'function') {
            await img.decode();
          }
        } catch {
          // Ignore decode rejection when image element itself is drawable
        }
        if (this.destroyed) {
          finish();
          return;
        }
        this.imageStates[index] = 'ready';

        if (Math.abs(index - this.targetFrame) <= 35) {
          this._ensureBitmap(index);
        }

        const targetIdx = Math.round(this.targetFrame);
        const currentIdx = Math.round(this.currentFrame);
        const closerThanDrawn =
          this.lastDrawnFrame === -1 ||
          Math.abs(index - currentIdx) < Math.abs(this.lastDrawnFrame - currentIdx);

        if (index === targetIdx || closerThanDrawn) {
          this.needsRedraw = true;
          this._scheduleRender();
        }
        finish();
      };

      img.onerror = () => {
        this.imageStates[index] = 'error';
        finish();
      };

      img.src = this._frameUrl(index);
    }

    _ensureBitmap(index) {
      if (this.bitmapDisabled || this.destroyed) return;
      if (this.bitmaps.has(index)) {
        const existing = this.bitmaps.get(index);
        this.bitmaps.delete(index);
        this.bitmaps.set(index, existing);
        return;
      }
      if (this.bitmapPending.has(index)) return;
      const img = this.images[index];
      if (!img || this.imageStates[index] !== 'ready') return;

      this.bitmapPending.add(index);
      createImageBitmap(img)
        .then((bitmap) => {
          this.bitmapPending.delete(index);
          if (this.destroyed) {
            bitmap.close();
            return;
          }
          this.bitmaps.set(index, bitmap);
          this._evictBitmapsIfNeeded();
          if (Math.round(this.currentFrame) === index) {
            this.needsRedraw = true;
            this._scheduleRender();
          }
        })
        .catch(() => {
          this.bitmapPending.delete(index);
          this.bitmapDisabled = true;
        });
    }

    _evictBitmapsIfNeeded() {
      while (this.bitmaps.size > this.maxBitmapCache) {
        const oldestKey = this.bitmaps.keys().next().value;
        const oldestBitmap = this.bitmaps.get(oldestKey);
        this.bitmaps.delete(oldestKey);
        if (oldestBitmap && typeof oldestBitmap.close === 'function') {
          oldestBitmap.close();
        }
      }
    }

    _prefetchBitmapWindow(centerIndex) {
      if (this.bitmapDisabled) return;
      const radius = 25;
      for (let offset = radius; offset >= 0; offset--) {
        if (offset > 0 && centerIndex - offset >= 0) {
          this._ensureBitmap(centerIndex - offset);
        }
        if (centerIndex + offset < this.frameCount) {
          this._ensureBitmap(centerIndex + offset);
        }
      }
    }

    _onMotionChange(event) {
      this.prefersReducedMotion = event.matches;
      if (this.prefersReducedMotion) {
        this.currentFrame = this.targetFrame;
        this.needsRedraw = true;
        this._scheduleRender();
      }
    }

    _onResize() {
      const sizeChanged = this._updateCanvasSize();
      this._updateTargetFromScroll();
      if (sizeChanged) {
        this.needsRedraw = true;
      }
      this._scheduleRender();
    }

    _onScroll() {
      const prevTarget = this.targetFrame;
      this._updateTargetFromScroll();
      if (Math.abs(this.targetFrame - prevTarget) > 3) {
        this._prioritizeAround(Math.round(this.targetFrame));
      }
      this._scheduleRender();
    }

    _updateCanvasSize() {
      const rect = this.canvas.getBoundingClientRect();
      const nextWidth = Math.max(1, Math.round(rect.width));
      const nextHeight = Math.max(1, Math.round(rect.height));
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);

      const pixelW = Math.round(nextWidth * nextDpr);
      const pixelH = Math.round(nextHeight * nextDpr);

      if (
        this.canvas.width === pixelW &&
        this.canvas.height === pixelH &&
        this.cssWidth === nextWidth &&
        this.cssHeight === nextHeight
      ) {
        return false;
      }

      this.cssWidth = nextWidth;
      this.cssHeight = nextHeight;
      this.dpr = nextDpr;
      this.canvas.width = pixelW;
      this.canvas.height = pixelH;

      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.ctx.imageSmoothingEnabled = true;
      this.ctx.imageSmoothingQuality = 'high';
      return true;
    }

    _updateTargetFromScroll() {
      const doc = document.documentElement;
      const scrollableDistance = doc.scrollHeight - window.innerHeight;
      const rawProgress = scrollableDistance > 0 ? window.scrollY / scrollableDistance : 0;
      const progress = Math.min(1, Math.max(0, rawProgress));
      this.targetFrame = progress * (this.frameCount - 1);
    }

    _scheduleRender() {
      if (this.destroyed || this.rafId) return;
      this.lastTimestamp = 0;
      this.rafId = window.requestAnimationFrame(this._tick);
    }

    _tick(timestamp) {
      this.rafId = 0;
      if (this.destroyed) return;

      const dt = this.lastTimestamp
        ? Math.min(0.05, (timestamp - this.lastTimestamp) / 1000)
        : 1 / 60;
      this.lastTimestamp = timestamp;

      const diff = this.targetFrame - this.currentFrame;
      if (this.prefersReducedMotion || Math.abs(diff) < 0.01) {
        this.currentFrame = this.targetFrame;
      } else {
        const alpha = 1 - Math.exp(-this.damping * dt);
        this.currentFrame += diff * alpha;
      }

      const desiredIndex = Math.min(
        this.frameCount - 1,
        Math.max(0, Math.round(this.currentFrame))
      );

      if (desiredIndex !== this.lastDrawnFrame || this.needsRedraw) {
        this._drawBestAvailableFrame(desiredIndex);
        this._prefetchBitmapWindow(desiredIndex);
      }

      if (Math.abs(this.targetFrame - this.currentFrame) >= 0.01) {
        this.rafId = window.requestAnimationFrame(this._tick);
      } else {
        this.lastTimestamp = 0;
      }
    }

    _findDrawableSource(desiredIndex) {
      const direct = this._getDrawableAt(desiredIndex);
      if (direct) return { index: desiredIndex, source: direct };

      for (let offset = 1; offset < this.frameCount; offset++) {
        if (desiredIndex - offset >= 0) {
          const prev = this._getDrawableAt(desiredIndex - offset);
          if (prev) return { index: desiredIndex - offset, source: prev };
        }
        if (desiredIndex + offset < this.frameCount) {
          const next = this._getDrawableAt(desiredIndex + offset);
          if (next) return { index: desiredIndex + offset, source: next };
        }
      }
      return null;
    }

    _getDrawableAt(index) {
      if (this.bitmaps.has(index)) {
        const bmp = this.bitmaps.get(index);
        this.bitmaps.delete(index);
        this.bitmaps.set(index, bmp);
        return bmp;
      }
      const img = this.images[index];
      if (img && this.imageStates[index] === 'ready' && img.naturalWidth > 0) {
        return img;
      }
      return null;
    }

    _drawBestAvailableFrame(desiredIndex) {
      const found = this._findDrawableSource(desiredIndex);
      if (!found) {
        this.ctx.fillStyle = '#000000';
        this.ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
        return;
      }

      const { source, index } = found;
      if (index === this.lastDrawnFrame && !this.needsRedraw) {
        return;
      }

      const srcWidth = source.width || source.naturalWidth;
      const srcHeight = source.height || source.naturalHeight;
      if (!srcWidth || !srcHeight) return;

      const scale = Math.max(this.cssWidth / srcWidth, this.cssHeight / srcHeight);
      const drawWidth = srcWidth * scale;
      const drawHeight = srcHeight * scale;
      const dx = (this.cssWidth - drawWidth) * 0.5;
      const dy = (this.cssHeight - drawHeight) * 0.18;

      this.ctx.fillStyle = '#000000';
      this.ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
      this.ctx.drawImage(source, dx, dy, drawWidth, drawHeight);

      this.lastDrawnFrame = index;
      this.needsRedraw = false;
    }
  }

  /**
   * Subtle glowing 3D wireframe octahedron rendered inside the hero laptop screen.
   */
  function initLaptopWireframe(canvas) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const vertices = [
      [0, -1, 0],
      [1, 0, 0],
      [0, 0, 1],
      [-1, 0, 0],
      [0, 0, -1],
      [0, 1, 0],
    ];
    const edges = [
      [0, 1], [0, 2], [0, 3], [0, 4],
      [5, 1], [5, 2], [5, 3], [5, 4],
      [1, 2], [2, 3], [3, 4], [4, 1],
    ];

    let angle = 0.6;
    const render = () => {
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      const cosY = Math.cos(angle);
      const sinY = Math.sin(angle);
      const cosX = Math.cos(0.35);
      const sinX = Math.sin(0.35);

      const projected = vertices.map(([vx, vy, vz]) => {
        const x1 = vx * cosY - vz * sinY;
        const z1 = vx * sinY + vz * cosY;
        const y2 = vy * cosX - z1 * sinX;
        const z2 = vy * sinX + z1 * cosX;
        const scale = 128 / (3.1 + z2);
        return [w / 2 + x1 * scale, h / 2 + y2 * scale];
      });

      ctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
      ctx.lineWidth = 1.6;
      ctx.shadowColor = 'rgba(34, 211, 238, 0.8)';
      ctx.shadowBlur = 10;

      ctx.beginPath();
      for (const [a, b] of edges) {
        ctx.moveTo(projected[a][0], projected[a][1]);
        ctx.lineTo(projected[b][0], projected[b][1]);
      }
      ctx.stroke();

      ctx.fillStyle = '#a5f3fc';
      for (const [px, py] of projected) {
        ctx.beginPath();
        ctx.arc(px, py, 2.1, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    render();
    if (reducedMotion) return;

    let raf = 0;
    const loop = () => {
      angle += 0.012;
      render();
      raf = window.requestAnimationFrame(loop);
    };

    const observer = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) {
        if (!raf) raf = window.requestAnimationFrame(loop);
      } else if (raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
    });
    observer.observe(canvas);
  }

  /**
   * Portfolio UI interactions: navigation, skill bar reveal, expandable grids, and modals.
   */
  function initPortfolioUI() {
    const navbar = document.getElementById('navbar');
    const navPill = document.getElementById('nav-pill');
    const navToggle = document.getElementById('nav-toggle');
    const navLinks = document.querySelectorAll('[data-nav]');
    const skillsGrid = document.getElementById('skills-grid');
    const projectsGrid = document.getElementById('projects-grid');
    const toggleSkillsBtn = document.getElementById('toggle-skills-btn');
    const toggleProjectsBtn = document.getElementById('toggle-projects-btn');
    const modal = document.getElementById('portfolio-modal');
    const modalBody = document.getElementById('modal-body');
    const modalClose = document.getElementById('modal-close');
    const modalBackdrop = document.getElementById('modal-backdrop');

    const PROJECT_DATA = {
      analytics: {
        title: 'Analytics Dashboard',
        subtitle: 'Next.js · TypeScript · Tailwind CSS',
        summary:
          'High-throughput telemetry dashboard streaming live funnel metrics, retention cohorts, and custom interactive chart views with sub-50ms filter updates.',
        highlights: [
          'Server-rendered streaming summaries paired with virtualized event tables.',
          'Accessible keyboard-navigable SVG charts and CSV export pipelines.',
          'Role-based workspace permissions backed by PostgreSQL.',
        ],
      },
      saas: {
        title: 'SaaS Landing Page',
        subtitle: 'React · Tailwind CSS · Framer Motion',
        summary:
          'Conversion-focused marketing site featuring interactive product tours, animated pricing toggles, and 99 Lighthouse performance scores.',
        highlights: [
          'GPU-composited scroll choreography with reduced-motion fallbacks.',
          'Modular design tokens shared across marketing pages and docs.',
          'Zero-CLS responsive layouts across mobile, tablet, and desktop.',
        ],
      },
      ecommerce: {
        title: 'E-commerce Store',
        subtitle: 'Next.js · Stripe · PostgreSQL',
        summary:
          'End-to-end digital commerce storefront with instant faceted search, optimistic cart management, Stripe Checkout webhooks, and an inventory admin suite.',
        highlights: [
          'Idempotent Stripe webhook processing and real-time stock reservations.',
          'Admin dashboard for catalog management, discounts, and order fulfillment.',
          'Optimized edge caching for product pages and image variants.',
        ],
      },
      aichat: {
        title: 'AI Chat Application',
        subtitle: 'Next.js · OpenAI · Tailwind CSS',
        summary:
          'Real-time streaming AI workspace supporting multi-thread history, syntax-highlighted code blocks, prompt templates, and token usage analytics.',
        highlights: [
          'Server-Sent Events (SSE) token streaming with clean abort handling.',
          'Markdown + syntax highlighting with one-click snippet copy.',
          'Persistent conversation branching and full-text thread search.',
        ],
      },
      devtools: {
        title: 'Cloud Deploy CLI',
        subtitle: 'TypeScript · Docker · AWS',
        summary:
          'Developer deployment CLI and web console for provisioning containerized previews, inspecting build logs, and rolling back releases in seconds.',
        highlights: [
          'Deterministic multi-stage Docker builds with layer caching.',
          'Live websocket log tailing and health-check verification.',
        ],
      },
      collab: {
        title: 'Realtime Whiteboard',
        subtitle: 'React · WebSockets · Redis',
        summary:
          'Collaborative infinite canvas supporting live multiplayer cursors, sticky notes, vector shapes, and conflict-free state merging.',
        highlights: [
          'Low-latency Redis pub/sub room sync across distributed nodes.',
          'Smooth 60fps pan/zoom canvas with PNG and SVG export.',
        ],
      },
    };

    const smoothScrollTo = (targetEl) => {
      if (!targetEl) return;
      const top = Math.max(0, targetEl.getBoundingClientRect().top + window.scrollY - 76);
      window.scrollTo({ top, behavior: 'smooth' });
    };

    const setActiveNav = (key) => {
      document.querySelectorAll('.nav-pill__link').forEach((link) => {
        link.classList.toggle('is-active', link.dataset.nav === key);
      });
    };

    const openModal = (html) => {
      modalBody.innerHTML = html;
      modal.hidden = false;
      document.body.style.overflow = 'hidden';
      modalClose.focus();
    };

    const closeModal = () => {
      modal.hidden = true;
      modalBody.innerHTML = '';
      document.body.style.overflow = '';
    };

    const openContactModal = () => {
      openModal(`
        <h3 class="modal__title" id="modal-title">Let's Build Together</h3>
        <p class="modal__subtitle">Send a quick project note or copy my email directly.</p>
        <form class="modal-form" id="contact-modal-form">
          <label class="modal-field">
            <span>Name</span>
            <input type="text" name="name" placeholder="Your name" required />
          </label>
          <label class="modal-field">
            <span>Email</span>
            <input type="email" name="email" placeholder="you@example.com" required />
          </label>
          <label class="modal-field">
            <span>Project Brief</span>
            <textarea name="message" rows="3" placeholder="Tell me about your timeline and goals..." required></textarea>
          </label>
          <div id="contact-form-feedback"></div>
          <div class="modal-actions">
            <button type="submit" class="btn btn--primary">Send Message</button>
            <button type="button" class="btn btn--glass" id="copy-email-btn">Copy Email (milind@devportfolio.dev)</button>
          </div>
        </form>
      `);

      const form = document.getElementById('contact-modal-form');
      const feedback = document.getElementById('contact-form-feedback');
      const copyBtn = document.getElementById('copy-email-btn');

      form?.addEventListener('submit', (e) => {
        e.preventDefault();
        feedback.innerHTML =
          '<div class="modal-status">Thanks! Your message has been prepared for Milind Rewatkar.</div>';
        form.reset();
      });

      copyBtn?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText('milind@devportfolio.dev');
          copyBtn.textContent = 'Copied!';
        } catch {
          copyBtn.textContent = 'milind@devportfolio.dev';
        }
      });
    };

    const openBlogModal = () => {
      openModal(`
        <h3 class="modal__title" id="modal-title">Recent Engineering Notes</h3>
        <p class="modal__subtitle">Short write-ups on frontend performance, systems, and UI craft.</p>
        <div class="modal-list">
          <div class="modal-list__item">
            <h4>60fps Scroll-Driven Canvas Sequences on the Web</h4>
            <p>Combining bounded priority preloading, off-thread decode(), and LRU ImageBitmap caching for zero-jank motion.</p>
          </div>
          <div class="modal-list__item">
            <h4>Type-Safe Full-Stack Contracts with Next.js &amp; PostgreSQL</h4>
            <p>Sharing validation schemas cleanly across API boundaries without duplicating runtime checks.</p>
          </div>
          <div class="modal-list__item">
            <h4>Designing High-Contrast Glassmorphism for Dark UIs</h4>
            <p>Balancing backdrop blur budgets, specular border highlights, and accessible text contrast.</p>
          </div>
        </div>
      `);
    };

    const openCvModal = () => {
      openModal(`
        <h3 class="modal__title" id="modal-title">Milind Rewatkar — Curriculum Vitae</h3>
        <p class="modal__subtitle">Full Stack Web Developer · 5+ Years Experience · Available for Freelance</p>
        <div class="modal-list">
          <div class="modal-list__item">
            <h4>Core Stack</h4>
            <p>React, Next.js, TypeScript, Node.js, Tailwind CSS, PostgreSQL, Docker, AWS</p>
          </div>
          <div class="modal-list__item">
            <h4>Track Record</h4>
            <p>25+ shipped web applications, 10+ long-term client engagements, and 100% job completion rate.</p>
          </div>
        </div>
        <div class="modal-actions" style="margin-top: 18px;">
          <button type="button" class="btn btn--primary" id="download-cv-file-btn">Download Resume (.txt)</button>
          <button type="button" class="btn btn--glass" id="close-cv-btn">Close</button>
        </div>
      `);

      document.getElementById('close-cv-btn')?.addEventListener('click', closeModal);
      document.getElementById('download-cv-file-btn')?.addEventListener('click', () => {
        const resumeText = [
          'MILIND REWATKAR — FULL STACK WEB DEVELOPER',
          '==========================================',
          'Experience: 5+ Years | Completed Projects: 25+ | Job Success: 100%',
          '',
          'CORE SKILLS',
          '- Frontend: React, Next.js, TypeScript, Tailwind CSS, Framer Motion',
          '- Backend & Data: Node.js, PostgreSQL, GraphQL, Redis, Prisma',
          '- Infrastructure: Docker, AWS, CI/CD',
          '',
          'SELECTED PROJECTS',
          '1. Analytics Dashboard (Next.js, TypeScript, Tailwind)',
          '2. SaaS Landing Page (React, Tailwind CSS, Framer)',
          '3. E-commerce Store (Next.js, Stripe, PostgreSQL)',
          '4. AI Chat Application (Next.js, OpenAI, Tailwind)',
          '',
          'Contact: milind@devportfolio.dev',
        ].join('\n');

        const blob = new Blob([resumeText], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'Milind_Rewatkar_CV.txt';
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      });
    };

    const openProjectModal = (projectId) => {
      const data = PROJECT_DATA[projectId];
      if (!data) return;
      openModal(`
        <h3 class="modal__title" id="modal-title">${data.title}</h3>
        <p class="modal__subtitle">${data.subtitle}</p>
        <p style="font-size: 0.9rem; color: var(--text-secondary); margin-bottom: 16px;">${data.summary}</p>
        <div class="modal-list">
          ${data.highlights
            .map(
              (item, idx) => `
              <div class="modal-list__item">
                <h4>Highlight 0${idx + 1}</h4>
                <p>${item}</p>
              </div>`
            )
            .join('')}
        </div>
      `);
    };

    // Navbar scroll appearance & active section tracking
    const sectionKeys = ['home', 'skills', 'projects', 'contact'];
    let navLockUntil = 0;
    const updateActiveFromScroll = () => {
      if (navbar) {
        navbar.classList.toggle('is-scrolled', window.scrollY > 24);
      }

      if (Date.now() < navLockUntil) return;

      const probe = window.scrollY + window.innerHeight * 0.35;
      let currentKey = 'home';
      for (const id of sectionKeys) {
        const el = document.getElementById(id);
        if (el && el.offsetTop <= probe) {
          currentKey = id;
        }
      }
      setActiveNav(currentKey);
    };

    window.addEventListener('scroll', updateActiveFromScroll, { passive: true });
    updateActiveFromScroll();

    // Mobile nav toggle
    navToggle?.addEventListener('click', () => {
      const isOpen = navPill.classList.toggle('is-open');
      navToggle.setAttribute('aria-expanded', String(isOpen));
    });

    // Navigation link routing
    navLinks.forEach((link) => {
      link.addEventListener('click', (e) => {
        const key = link.dataset.nav;
        e.preventDefault();
        navPill?.classList.remove('is-open');
        navToggle?.setAttribute('aria-expanded', 'false');

        if (key === 'blog') {
          openBlogModal();
          return;
        }
        navLockUntil = Date.now() + 700;
        if (key === 'home') {
          window.scrollTo({ top: 0, behavior: 'smooth' });
          setActiveNav('home');
          return;
        }
        if (key === 'about') {
          smoothScrollTo(document.getElementById('home'));
          setActiveNav('about');
          return;
        }
        smoothScrollTo(document.getElementById(key));
        setActiveNav(key);
      });
    });

    document.querySelector('.brand')?.addEventListener('click', (e) => {
      e.preventDefault();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.getElementById('view-work-btn')?.addEventListener('click', (e) => {
      e.preventDefault();
      smoothScrollTo(document.getElementById('projects'));
    });

    document.getElementById('scroll-down-btn')?.addEventListener('click', () => {
      smoothScrollTo(document.getElementById('skills'));
    });

    document.getElementById('back-to-top-btn')?.addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.getElementById('lets-talk-btn')?.addEventListener('click', openContactModal);
    document.getElementById('get-in-touch-btn')?.addEventListener('click', openContactModal);
    document.getElementById('download-cv-btn')?.addEventListener('click', openCvModal);

    // Social links feedback modal/notice (prevents dead # jumps)
    document.querySelectorAll('.social-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const name = btn.dataset.social || 'Profile';
        openModal(`
          <h3 class="modal__title" id="modal-title">${name} Profile</h3>
          <p class="modal__subtitle">Connect with Milind Rewatkar on ${name}.</p>
          <div class="modal-list">
            <div class="modal-list__item">
              <h4>Handle</h4>
              <p>@milindrewatkar-dev · Available for full-stack collaborations and consulting.</p>
            </div>
          </div>
          <div class="modal-actions" style="margin-top: 16px;">
            <button type="button" class="btn btn--primary" id="social-contact-btn">Send Direct Inquiry</button>
          </div>
        `);
        document.getElementById('social-contact-btn')?.addEventListener('click', openContactModal);
      });
    });

    // Reveal skill progress bars smoothly when scrolled into view
    if (skillsGrid && typeof IntersectionObserver === 'function') {
      const skillObs = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            skillsGrid.classList.add('is-visible');
            skillObs.disconnect();
          }
        },
        { threshold: 0.15 }
      );
      skillObs.observe(skillsGrid);
    } else if (skillsGrid) {
      skillsGrid.classList.add('is-visible');
    }

    // Expandable Skills toggle
    let skillsExpanded = false;
    toggleSkillsBtn?.addEventListener('click', () => {
      skillsExpanded = !skillsExpanded;
      skillsGrid?.querySelectorAll('.skill-card--extra').forEach((card) => {
        card.hidden = !skillsExpanded;
      });
      const label = toggleSkillsBtn.querySelector('span');
      if (label) label.textContent = skillsExpanded ? 'Show Featured Skills' : 'View All Skills';
      skillsGrid?.classList.add('is-visible');
    });

    // Expandable Projects toggle
    let projectsExpanded = false;
    toggleProjectsBtn?.addEventListener('click', () => {
      projectsExpanded = !projectsExpanded;
      projectsGrid?.querySelectorAll('.project-card--extra').forEach((card) => {
        card.hidden = !projectsExpanded;
      });
      const label = toggleProjectsBtn.querySelector('span');
      if (label) label.textContent = projectsExpanded ? 'Show Featured Projects' : 'View All Projects';
    });

    // Project card clicks & keyboard activation
    document.querySelectorAll('.project-card[data-project-id]').forEach((card) => {
      card.addEventListener('click', () => {
        openProjectModal(card.dataset.projectId);
      });
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openProjectModal(card.dataset.projectId);
        }
      });
    });

    // Modal closing handlers
    modalClose?.addEventListener('click', closeModal);
    modalBackdrop?.addEventListener('click', closeModal);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modal && !modal.hidden) {
        closeModal();
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    const canvas = document.getElementById('sequence-canvas');
    const scrim = document.getElementById('sequence-scrim');
    if (canvas) {
      window.__portfolioScrollSequence = new ScrollFrameSequence({
        canvas,
        scrim,
        folderPath: './googleFlow_all_frames_24fps_PNG',
        frameCount: 151,
        framePrefix: 'frame_',
        frameExtension: '.png',
        padLength: 4,
        damping: 12,
        maxBitmapCache: 80,
        concurrency: 6,
      });
    }

    initLaptopWireframe(document.getElementById('wireframe-canvas'));
    initPortfolioUI();
  });
})();
