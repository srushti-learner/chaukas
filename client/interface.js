(() => {
  const toggle = document.getElementById("menu-toggle");
  const menu = document.getElementById("mobileMenu");
  const main = document.getElementById("application");
  const footer = document.getElementById("safety-note");
  const brand = document.querySelector(".brand");
  const wideScreen = matchMedia("(min-width: 901px)");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const video = document.querySelector(".hero__media video");
  const filmToggle = document.getElementById("film-toggle");
  let filmPaused = false;
  let returnFocus;

  if (!reducedMotion.matches && document.timeline) {
    const startTime = document.timeline.currentTime;
    document.querySelectorAll("[data-entrance]").forEach((element, index) => {
      const animation = element.animate(
        [{ opacity: 0, transform: "translateY(14px)" }, { opacity: 1, transform: "translateY(0)" }],
        { duration: 650, delay: index * 65, easing: "cubic-bezier(.16, 1, .3, 1)", fill: "both" },
      );
      animation.startTime = startTime;
      animation.onfinish = () => animation.cancel();
    });
  }

  const menuLinks = () => [...menu.querySelectorAll("a")].filter(link => !link.hidden);

  function setMenu(open, restoreFocus = true) {
    if (open) returnFocus = document.activeElement;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    menu.classList.toggle("is-open", open);
    menu.inert = !open;
    menu.setAttribute("aria-hidden", String(!open));
    main.inert = footer.inert = brand.inert = open;
    document.body.classList.toggle("menu-open", open);
    if (open) (menuLinks()[0] || toggle).focus();
    else if (restoreFocus) returnFocus?.focus();
  }

  toggle.addEventListener("click", () => setMenu(toggle.getAttribute("aria-expanded") !== "true"));
  menu.addEventListener("click", event => {
    if (event.target === menu) setMenu(false);
  });
  document.addEventListener("keydown", event => {
    if (toggle.getAttribute("aria-expanded") !== "true") return;
    if (event.key === "Escape") {
      event.preventDefault();
      setMenu(false);
    } else if (event.key === "Tab") {
      const controls = [toggle, ...menuLinks()];
      const index = controls.indexOf(document.activeElement);
      if (event.shiftKey && index <= 0) {
        event.preventDefault();
        controls.at(-1).focus();
      } else if (!event.shiftKey && (index === controls.length - 1 || index === -1)) {
        event.preventDefault();
        toggle.focus();
      }
    }
  });
  wideScreen.addEventListener("change", event => {
    if (event.matches && toggle.getAttribute("aria-expanded") === "true") {
      setMenu(false, false);
      brand.focus();
    }
  });

  document.querySelectorAll('a[href^="#"]').forEach(link => {
    link.addEventListener("click", event => {
      let target = document.getElementById(link.hash.slice(1));
      if (!target) return;
      event.preventDefault();
      if (toggle.getAttribute("aria-expanded") === "true") setMenu(false, false);
      if (document.body.classList.contains("plant-demo") && link.dataset.plantTab) {
        const tab = [...document.getElementById("board-tabs").children]
          .find(item => item.dataset.panel === link.dataset.plantTab);
        if (!tab) {
          console.warn("The requested plant workspace section is unavailable.");
          return;
        }
        tab.click();
        if (link.dataset.plantTab === "documents") target = document.getElementById("board-documents");
      }
      if (target instanceof HTMLDetailsElement) target.open = true;
      main.scrollTo({
        top: target === main ? 0 : main.scrollTop + target.getBoundingClientRect().top - main.getBoundingClientRect().top - 12,
        behavior: reducedMotion.matches ? "instant" : "smooth",
      });
      const focusTarget = target.querySelector("summary") || target;
      if (!focusTarget.hasAttribute("tabindex")) focusTarget.setAttribute("tabindex", "-1");
      focusTarget.focus({ preventScroll: true });
    });
  });

  if (video && filmToggle) {
    function updateFilmControl() {
      filmToggle.textContent = video.paused ? "Play film" : "Pause film";
      filmToggle.setAttribute("aria-label", video.paused ? "Play background film" : "Pause background film");
      filmToggle.disabled = reducedMotion.matches || video.error !== null;
    }
    function syncFilm() {
      if (filmPaused || reducedMotion.matches || document.hidden) video.pause();
      else video.play().catch(updateFilmControl);
      updateFilmControl();
    }
    filmToggle.addEventListener("click", () => {
      filmPaused = !video.paused;
      syncFilm();
    });
    video.addEventListener("play", updateFilmControl);
    video.addEventListener("pause", updateFilmControl);
    video.addEventListener("error", () => {
      filmToggle.textContent = "Still image";
      filmToggle.disabled = true;
    });
    reducedMotion.addEventListener("change", syncFilm);
    document.addEventListener("visibilitychange", syncFilm);
    syncFilm();
  }
})();
