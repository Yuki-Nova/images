/* OSS album · 星轨雕版原比例画廊前端控制器 */
(function () {
    'use strict';

    var PAGE_SIZE = 48;
    var CATEGORY_API = 'api/categories';
    var PROCESS_VIEW = '?x-oss-process=image/auto-orient,1/resize,w_1280/quality,q_80/format,webp';

    var mainEl = document.querySelector('main.wrap');
    var isStatic = mainEl && mainEl.dataset.static === '1';

    var data = [];
    try {
        data = JSON.parse(document.getElementById('gallery-data').textContent || '[]');
    } catch (e) { /* keep empty */ }

    var grid = document.getElementById('grid');
    var emptyTip = document.getElementById('empty-tip');
    var filterBar = document.getElementById('filter-bar');
    var countEl = document.getElementById('gallery-count');
    var pageInfo = document.getElementById('page-info');
    var pagePrev = document.getElementById('page-prev');
    var pageNext = document.getElementById('page-next');
    var adminToggle = document.getElementById('admin-toggle');

    var lightbox = document.getElementById('lightbox');
    var lbImg = document.getElementById('lb-img');
    var lbCounter = document.getElementById('lb-counter');
    var lbBadge = document.getElementById('lb-badge');
    var lbName = document.getElementById('lb-name');
    var lbSub = document.getElementById('lb-sub');
    var lbAdminBox = document.getElementById('lb-admin-box');
    var lbCat = document.getElementById('lb-cat');
    var lbCatList = document.getElementById('lb-cat-list');
    var lbOrig = document.getElementById('lb-orig');
    var lbCopy = document.getElementById('lb-copy');

    var authModal = document.getElementById('auth-modal');
    var authPwd = document.getElementById('auth-pwd');
    var authErr = document.getElementById('auth-err');
    var authSubmit = document.getElementById('auth-submit');
    var authCancel = document.getElementById('auth-cancel');

    var categoryMap = {};
    var filter = 'ALL';
    var page = 1;
    var filtered = [];
    var lbIndex = -1;
    var touchX = null;
    var adminMode = false;
    var lastFocus = null;
    var pendingSaveCallback = null;

    /* ---------- auth token (统一 gallery-token，兼容旧 gallery_token) ---------- */
    function getToken() {
        try {
            var tok = localStorage.getItem('gallery-token');
            if (tok) return tok;
            var legacy = localStorage.getItem('gallery_token');
            if (legacy) {
                localStorage.setItem('gallery-token', legacy);
                localStorage.removeItem('gallery_token');
                return legacy;
            }
        } catch (e) { /* ignore */ }
        return '';
    }

    function setToken(tok) {
        try {
            if (tok) localStorage.setItem('gallery-token', tok);
            else {
                localStorage.removeItem('gallery-token');
                localStorage.removeItem('gallery_token');
            }
        } catch (e) { /* ignore */ }
    }

    /* ---------- data helpers ---------- */
    function catOf(key) {
        return (categoryMap[key] || '').trim();
    }

    function isOversized(d) {
        return !d || d.thumb === d.url;
    }

    function viewUrlFor(d) {
        return isOversized(d) ? d.url : d.url + PROCESS_VIEW;
    }

    function fallbackToOriginal(d) {
        if (d && d.thumb !== d.url) {
            d.thumb = d.url;
            return true;
        }
        return false;
    }

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function buildChips() {
        var counts = {};
        data.forEach(function (d) {
            var c = catOf(d.key) || 'UNCAT';
            counts[c] = (counts[c] || 0) + 1;
        });

        var cats = Object.keys(counts).filter(function (c) { return c !== 'UNCAT'; });
        cats.sort(function (a, b) { return (counts[b] || 0) - (counts[a] || 0); });

        if (lbCatList) {
            lbCatList.innerHTML = cats.map(function (c) {
                return '<option value="' + esc(c) + '">';
            }).join('');
        }

        filterBar.innerHTML = '';
        var pairs = [['ALL', '全部 (' + data.length + ')']];
        cats.forEach(function (c) {
            pairs.push([c, c + ' (' + counts[c] + ')']);
        });
        if (counts.UNCAT) {
            pairs.push(['UNCAT', '未分类 (' + counts.UNCAT + ')']);
        }

        pairs.forEach(function (pair) {
            var chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'filter-chip' + (pair[0] === filter ? ' active' : '');
            chip.dataset.value = pair[0];
            chip.textContent = pair[1];
            chip.addEventListener('click', function () {
                filter = pair[0];
                page = 1;
                filterBar.querySelectorAll('.filter-chip').forEach(function (c) {
                    c.classList.toggle('active', c.dataset.value === filter);
                });
                render();
            });
            filterBar.appendChild(chip);
        });
    }

    /* ---------- render ---------- */
    function applyFilter() {
        filtered = data.filter(function (d) {
            var c = catOf(d.key);
            if (filter === 'ALL') return true;
            if (filter === 'UNCAT') return !c;
            return c === filter;
        });
        countEl.textContent = filtered.length === data.length
            ? ('共 ' + data.length + ' 幅')
            : (filtered.length + ' / ' + data.length + ' 幅');
    }

    function render() {
        applyFilter();
        var total = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
        if (page > total) page = total;
        var start = (page - 1) * PAGE_SIZE;
        var slice = filtered.slice(start, start + PAGE_SIZE);

        emptyTip.hidden = filtered.length > 0;

        var html = slice.map(function (d, i) {
            var cat = catOf(d.key) || '未分类';
            return '<figure class="card" tabindex="0" role="button" aria-label="查看 ' + esc(d.name) + '" data-key="' + esc(d.key) + '" data-idx="' + (start + i) + '">' +
                '<div class="card-media">' +
                '<img src="' + esc(d.thumb) + '" alt="' + esc(d.name) + '" loading="lazy" decoding="async">' +
                '</div>' +
                '<figcaption class="card-overlay">' +
                '<span class="card-badge">' + esc(cat) + '</span>' +
                '</figcaption>' +
                '</figure>';
        }).join('');

        grid.innerHTML = html;
        pageInfo.textContent = filtered.length ? page + ' / ' + total : '0 / 0';
        pagePrev.disabled = page <= 1;
        pageNext.disabled = page >= total;
    }

    /* ---------- categories ---------- */
    function useCategories(parsed) {
        categoryMap = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        buildChips();
        render();
    }

    function fetchCategories() {
        fetch(CATEGORY_API)
            .then(function (r) { return r.json(); })
            .then(function (res) {
                var parsed = res && typeof res === 'object' ? (res.categories || res) : {};
                useCategories(parsed);
            })
            .catch(function () {
                buildChips();
                render();
            });
    }

    function loadCategories() {
        var el = document.getElementById('initial-categories');
        if (el) {
            try {
                useCategories(JSON.parse(el.textContent || '{}'));
                return;
            } catch (e) { /* fall through */ }
        }
        fetchCategories();
    }

    /* ---------- auth modal ---------- */
    function openAuthModal(cb) {
        pendingSaveCallback = cb;
        authErr.hidden = true;
        authPwd.value = '';
        authModal.hidden = false;
        authPwd.focus();
    }

    function closeAuthModal() {
        authModal.hidden = true;
        pendingSaveCallback = null;
    }

    function submitAuth() {
        var pw = authPwd.value;
        if (!pw) return;
        fetch('api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: pw }),
        }).then(function (r) {
            return r.json().then(function (d) { return { ok: r.ok, data: d }; });
        }).then(function (res) {
            if (!res.ok || !res.data.token) {
                throw new Error(res.data.error || '密码错误');
            }
            setToken(res.data.token);
            var cb = pendingSaveCallback;
            closeAuthModal();
            if (cb) cb();
        }).catch(function (err) {
            authErr.textContent = err.message || '验证失败';
            authErr.hidden = false;
        });
    }

    function patchCategory(key, newVal) {
        var tok = getToken();
        if (!tok) {
            openAuthModal(function () { patchCategory(key, newVal); });
            return Promise.resolve({ deferred: true });
        }
        return fetch(CATEGORY_API, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'X-Auth-Token': tok,
            },
            body: JSON.stringify({ key: key, category: newVal }),
        }).then(function (r) {
            if (r.status === 401) {
                setToken('');
                openAuthModal(function () { patchCategory(key, newVal); });
                return { deferred: true };
            }
            if (!r.ok) throw new Error('保存失败 (' + r.status + ')');
            return r.json();
        });
    }

    /* ---------- admin mode ---------- */
    function syncAdminUi() {
        if (adminToggle) {
            adminToggle.classList.toggle('is-active', adminMode);
            adminToggle.textContent = adminMode ? '管理态' : '管理';
        }
        if (lbAdminBox) {
            lbAdminBox.hidden = isStatic || !adminMode;
        }
    }

    if (adminToggle) {
        if (getToken()) adminMode = true;
        syncAdminUi();
        adminToggle.addEventListener('click', function () {
            adminMode = !adminMode;
            syncAdminUi();
        });
    }

    /* ---------- lightbox ---------- */
    function openAt(idx) {
        var d = filtered[idx];
        if (!d) return;
        if (lightbox.hidden) lastFocus = document.activeElement;
        lbIndex = idx;
        var cat = catOf(d.key) || '未分类';
        lbCounter.textContent = (idx + 1) + ' / ' + filtered.length;
        lbBadge.textContent = cat;
        lbName.textContent = d.name;
        lbSub.textContent = d.time ? ('更新：' + String(d.time).slice(0, 10)) : '';
        lbCat.value = catOf(d.key);
        lbOrig.href = d.url;
        syncAdminUi();
        lightbox.hidden = false;
        document.body.style.overflow = 'hidden';
        lightbox.focus();

        var viewUrl = viewUrlFor(d);
        lbImg.src = d.thumb;
        if (viewUrl !== d.thumb) {
            var pre = new Image();
            pre.onload = function () {
                if (lbIndex === idx) lbImg.src = viewUrl;
            };
            pre.onerror = function () {
                if (lbIndex === idx && d.url && viewUrl !== d.url) {
                    d.thumb = d.url;
                    lbImg.src = d.url;
                }
            };
            pre.src = viewUrl;
        }

        // 绝不后台预载 >20MiB 原图
        [-1, 1].forEach(function (delta) {
            var n = filtered[idx + delta];
            if (n && !isOversized(n)) {
                var im = new Image();
                im.src = viewUrlFor(n);
            }
        });
    }

    function closeLb() {
        lightbox.hidden = true;
        lbImg.src = '';
        document.body.style.overflow = '';
        if (lastFocus && typeof lastFocus.focus === 'function') {
            lastFocus.focus();
            lastFocus = null;
        }
    }

    function step(delta) {
        if (!filtered.length) return;
        var next = (lbIndex + delta + filtered.length) % filtered.length;
        openAt(next);
    }

    function copyMarkdown() {
        var d = filtered[lbIndex];
        if (!d) return;
        var md = '![' + d.name + '](' + d.url + ')';
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(md).then(function () {
                lbCopy.textContent = '已复制';
                setTimeout(function () { lbCopy.textContent = 'Markdown'; }, 1500);
            }).catch(function () {});
        }
    }

    /* ---------- events ---------- */
    grid.addEventListener('click', function (e) {
        var card = e.target.closest('.card');
        if (card) openAt(Number(card.dataset.idx));
    });

    grid.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        var card = e.target.closest('.card');
        if (card) {
            e.preventDefault();
            openAt(Number(card.dataset.idx));
        }
    });

    grid.addEventListener('error', function (e) {
        var img = e.target;
        if (!img || img.tagName !== 'IMG') return;
        var card = img.closest('.card');
        var d = card ? filtered[Number(card.dataset.idx)] : null;
        if (fallbackToOriginal(d)) {
            img.src = d.url;
        } else if (!img.classList.contains('is-broken')) {
            img.classList.add('is-broken');
            img.insertAdjacentHTML('afterend', '<span class="card-failed">图片无法加载</span>');
        }
    }, true);

    lbImg.addEventListener('error', function () {
        if (lightbox.hidden || !lbImg.getAttribute('src')) return;
        var d = filtered[lbIndex];
        if (fallbackToOriginal(d)) lbImg.src = d.url;
    });

    lightbox.addEventListener('click', function (e) {
        if (e.target === lightbox || e.target.classList.contains('lightbox-stage')) {
            closeLb();
        }
    });

    document.getElementById('lb-close').addEventListener('click', closeLb);
    document.getElementById('lb-prev').addEventListener('click', function () { step(-1); });
    document.getElementById('lb-next').addEventListener('click', function () { step(1); });
    lbCopy.addEventListener('click', copyMarkdown);

    document.getElementById('lb-save-cat').addEventListener('click', function () {
        if (lbIndex < 0) return;
        var d = filtered[lbIndex];
        var oldVal = categoryMap[d.key];
        var val = lbCat.value.trim();

        patchCategory(d.key, val)
            .then(function (res) {
                if (res && res.deferred) return;
                if (val) categoryMap[d.key] = val;
                else delete categoryMap[d.key];
                lbBadge.textContent = val || '未分类';
                lbSub.textContent = '分类已保存';
                buildChips();
                render();
            })
            .catch(function (err) {
                if (oldVal !== undefined) categoryMap[d.key] = oldVal;
                else delete categoryMap[d.key];
                lbSub.textContent = String(err.message || err);
            });
    });

    authSubmit.addEventListener('click', submitAuth);
    authCancel.addEventListener('click', closeAuthModal);
    authPwd.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') submitAuth();
        if (e.key === 'Escape') closeAuthModal();
    });

    document.addEventListener('keydown', function (e) {
        if (!authModal.hidden) {
            if (e.key === 'Escape') closeAuthModal();
            return;
        }
        if (lightbox.hidden) return;
        if (document.activeElement && ['INPUT', 'TEXTAREA'].indexOf(document.activeElement.tagName) !== -1) {
            if (e.key === 'Escape') closeLb();
            return;
        }
        if (e.key === 'Escape') closeLb();
        else if (e.key === 'ArrowLeft') step(-1);
        else if (e.key === 'ArrowRight') step(1);
    });

    lightbox.addEventListener('touchstart', function (e) {
        touchX = e.touches[0].clientX;
    }, { passive: true });

    lightbox.addEventListener('touchend', function (e) {
        if (touchX === null) return;
        var dx = e.changedTouches[0].clientX - touchX;
        if (Math.abs(dx) > 40) step(dx < 0 ? 1 : -1);
        touchX = null;
    }, { passive: true });

    pagePrev.addEventListener('click', function () {
        if (page > 1) {
            page -= 1;
            render();
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });
    pageNext.addEventListener('click', function () {
        if (page < Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))) {
            page += 1;
            render();
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });

    var themeBtn = document.getElementById('themeBtn');
    if (themeBtn) {
        themeBtn.addEventListener('click', function () {
            var root = document.documentElement;
            var isLight = root.getAttribute('data-theme') === 'light';
            var next = isLight ? 'dark' : 'light';
            root.setAttribute('data-theme', next);
            try { localStorage.setItem('shiro-theme', next); } catch (e) { /* ignore */ }
        });
    }

    applyFilter();
    loadCategories();
})();
