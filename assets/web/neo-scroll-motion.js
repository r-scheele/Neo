/*
 * Neo scroll motion runtime.
 * Interaction model adapted from Oil Motion's interactive-motion.ts:
 * https://github.com/oil-oil/oil-motion
 *
 * MIT License
 * Copyright (c) 2026 Lin Zhihuang
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.
 */

(() => {
  const stories = [...document.querySelectorAll("[data-neo-motion]")];
  if (!stories.length) return;

  const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));
  const smoothstep = (start, end, value) => {
    const progress = clamp((value - start) / (end - start));
    return progress * progress * (3 - (2 * progress));
  };
  const mix = (start, end, progress) => start + ((end - start) * progress);
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const motionStories = stories.map((element) => ({
    element,
    current: reducedMotion ? 1 : 0,
    target: reducedMotion ? 1 : 0,
    velocity: 0,
    visible: reducedMotion,
    lastRendered: -1,
  }));

  const render = (story) => {
    const progress = clamp(story.current);
    if (Math.abs(progress - story.lastRendered) < 0.0005) return;
    story.lastRendered = progress;

    const start = 1 - smoothstep(0.18, 0.38, progress);
    const middle = smoothstep(0.14, 0.36, progress) * (1 - smoothstep(0.62, 0.82, progress));
    const end = smoothstep(0.58, 0.86, progress);
    const firstMove = smoothstep(0, 0.5, progress);
    const lastMove = smoothstep(0.5, 1, progress);
    const originX = mix(mix(24, 55, firstMove), 74, lastMove);
    const originY = mix(mix(58, 50, firstMove), 66, lastMove);
    const scale = mix(mix(1.34, 1.18, firstMove), 1.08, lastMove);

    story.element.setAttribute("style", [
      `--motion-p:${progress.toFixed(4)}`,
      `--motion-start:${start.toFixed(4)}`,
      `--motion-middle:${middle.toFixed(4)}`,
      `--motion-end:${end.toFixed(4)}`,
      `--motion-origin-x:${originX.toFixed(2)}`,
      `--motion-origin-y:${originY.toFixed(2)}`,
      `--motion-scale:${scale.toFixed(4)}`,
    ].join(";"));
  };

  const setTargets = () => {
    const viewport = window.innerHeight;
    for (const story of motionStories) {
      const rect = story.element.getBoundingClientRect();
      const stickyOffset = window.innerWidth <= 760 ? 0 : 72;
      const travel = Math.max(1, rect.height - viewport + stickyOffset);
      story.target = clamp((stickyOffset - rect.top) / travel);
    }
  };

  let animationFrame = 0;
  let lastTime = 0;
  const animate = (now) => {
    animationFrame = 0;
    const deltaTime = lastTime ? Math.min((now - lastTime) / 1000, 1 / 30) : 1 / 60;
    lastTime = now;
    let moving = false;

    for (const story of motionStories) {
      if (!story.visible) continue;
      if (reducedMotion) {
        story.current = 1;
        story.velocity = 0;
      } else {
        const smoothTime = 0.12;
        const maxSpeed = 2.2;
        const omega = 2 / smoothTime;
        const x = omega * deltaTime;
        const decay = 1 / (1 + x + (0.48 * x * x) + (0.235 * x * x * x));
        const change = clamp(story.current - story.target, -maxSpeed * smoothTime, maxSpeed * smoothTime);
        const limitedTarget = story.current - change;
        const temporary = (story.velocity + (omega * change)) * deltaTime;
        story.velocity = (story.velocity - (omega * temporary)) * decay;
        story.current = limitedTarget + ((change + temporary) * decay);
      }
      render(story);
      moving ||= Math.abs(story.target - story.current) > 0.001 || Math.abs(story.velocity) > 0.001;
    }

    if (moving) animationFrame = requestAnimationFrame(animate);
  };

  const schedule = () => {
    setTargets();
    if (!animationFrame) animationFrame = requestAnimationFrame(animate);
  };

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const story = motionStories.find((candidate) => candidate.element === entry.target);
      if (story) story.visible = entry.isIntersecting;
    }
    schedule();
  }, { rootMargin: "20% 0px" });

  motionStories.forEach((story) => {
    observer.observe(story.element);
    render(story);
  });

  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule, { passive: true });
  new ResizeObserver(schedule).observe(document.documentElement);
  schedule();
})();
