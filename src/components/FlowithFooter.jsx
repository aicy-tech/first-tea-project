"use client";

import React, { useEffect, useRef } from "react";
import { useTheme } from "next-themes";

export default function FlowithFooter() {
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const { theme, resolvedTheme } = useTheme();

  useEffect(() => {
    if (!containerRef.current || !canvasRef.current) return;

    const currentTheme = resolvedTheme || theme || 'dark';

    class FluidSimulation {
      constructor(canvas, container, theme) {
        this.canvas = canvas;
        this.container = container;
        this.theme = theme;
        this.init();
      }

      init() {
        const gl = this.canvas.getContext("webgl", {
          alpha: true,
          premultipliedAlpha: false,
          antialias: true,
          preserveDrawingBuffer: false,
        });

        if (!gl) {
          console.warn("WebGL not supported");
          return;
        }

        const ext = gl.getExtension("OES_texture_float");
        if (!ext) {
          console.warn("OES_texture_float not supported");
          return;
        }

        this.gl = gl;

        this.params = {
          cursorSize: 2,
          cursorPower: 50,
          distortionPower: 0.6,
          spreadSpeed: 1.0,
        };

        this.pointer = { x: 0.5, y: 0.5, dx: 0, dy: 0, moved: false };
        this.isVisible = true;
        this.isRendering = true;

        this.resizeCanvas();
        this.createShaders();
        this.initFBOs();
        this.loadTexture();
        this.setupEvents();
        this.render();
      }

      resizeCanvas() {
        const rect = this.container.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        this.canvas.width = rect.width * dpr;
        this.canvas.height = rect.height * dpr;
        this.canvas.style.width = rect.width + "px";
        this.canvas.style.height = rect.height + "px";

        this.dpr = dpr;

        const ratio = rect.width / rect.height;
        this.res = {
          w: Math.max(512 * ratio, rect.width * dpr * 0.5),
          h: Math.max(512, rect.height * dpr * 0.5),
        };
      }

      createShader(sourceCode, type) {
        const gl = this.gl;
        const shader = gl.createShader(type);
        gl.shaderSource(shader, sourceCode);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          console.error("Shader compile error:", gl.getShaderInfoLog(shader));
          return null;
        }
        return shader;
      }

      createProgram(fragSource) {
        const gl = this.gl;
        const vertSource = `
          precision highp float;
          varying vec2 vUv;
          attribute vec2 a_position;
          varying vec2 vL;
          varying vec2 vR;
          varying vec2 vT;
          varying vec2 vB;
          uniform vec2 u_texel;
          void main () {
            vUv = .5 * (a_position + 1.);
            vL = vUv - vec2(u_texel.x, 0.);
            vR = vUv + vec2(u_texel.x, 0.);
            vT = vUv + vec2(0., u_texel.y);
            vB = vUv - vec2(0., u_texel.y);
            gl_Position = vec4(a_position, 0., 1.);
          }
        `;

        const vertShader = this.createShader(vertSource, gl.VERTEX_SHADER);
        const fragShader = this.createShader(fragSource, gl.FRAGMENT_SHADER);

        const program = gl.createProgram();
        gl.attachShader(program, vertShader);
        gl.attachShader(program, fragShader);
        gl.linkProgram(program);

        const uniforms = {};
        const uniformCount = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < uniformCount; i++) {
          const name = gl.getActiveUniform(program, i).name;
          uniforms[name] = gl.getUniformLocation(program, name);
        }
        return { program, uniforms };
      }

      createShaders() {
        this.splatProgram = this.createProgram(`
          precision highp float;
          precision highp sampler2D;
          varying vec2 vUv;
          uniform sampler2D u_input_texture;
          uniform float u_ratio;
          uniform vec3 u_point_value;
          uniform vec2 u_point;
          uniform float u_point_size;
          void main () {
            vec2 p = vUv - u_point.xy;
            p.x *= u_ratio;
            vec3 splat = .6 * pow(2., -dot(p, p) / u_point_size) * u_point_value;
            vec3 base = texture2D(u_input_texture, vUv).xyz;
            gl_FragColor = vec4(base + splat, 1.);
          }
        `);

        this.divergenceProgram = this.createProgram(`
          precision highp float;
          precision highp sampler2D;
          varying highp vec2 vUv;
          varying highp vec2 vL;
          varying highp vec2 vR;
          varying highp vec2 vT;
          varying highp vec2 vB;
          uniform sampler2D u_velocity_texture;
          void main () {
            float L = texture2D(u_velocity_texture, vL).x;
            float R = texture2D(u_velocity_texture, vR).x;
            float T = texture2D(u_velocity_texture, vT).y;
            float B = texture2D(u_velocity_texture, vB).y;
            float div = .25 * (R - L + T - B);
            gl_FragColor = vec4(div, 0., 0., 1.);
          }
        `);

        this.pressureProgram = this.createProgram(`
          precision highp float;
          precision highp sampler2D;
          varying highp vec2 vUv;
          varying highp vec2 vL;
          varying highp vec2 vR;
          varying highp vec2 vT;
          varying highp vec2 vB;
          uniform sampler2D u_pressure_texture;
          uniform sampler2D u_divergence_texture;
          void main () {
            float L = texture2D(u_pressure_texture, vL).x;
            float R = texture2D(u_pressure_texture, vR).x;
            float T = texture2D(u_pressure_texture, vT).x;
            float B = texture2D(u_pressure_texture, vB).x;
            float divergence = texture2D(u_divergence_texture, vUv).x;
            float pressure = (L + R + B + T - divergence) * .25;
            gl_FragColor = vec4(pressure, 0., 0., 1.);
          }
        `);

        this.gradientSubtractProgram = this.createProgram(`
          precision highp float;
          precision highp sampler2D;
          varying highp vec2 vUv;
          varying highp vec2 vL;
          varying highp vec2 vR;
          varying highp vec2 vT;
          varying highp vec2 vB;
          uniform sampler2D u_pressure_texture;
          uniform sampler2D u_velocity_texture;
          void main () {
            float L = texture2D(u_pressure_texture, vL).x;
            float R = texture2D(u_pressure_texture, vR).x;
            float T = texture2D(u_pressure_texture, vT).x;
            float B = texture2D(u_pressure_texture, vB).x;
            vec2 velocity = texture2D(u_velocity_texture, vUv).xy;
            velocity.xy -= vec2(R - L, T - B);
            gl_FragColor = vec4(velocity, 0., 1.);
          }
        `);

        this.advectionProgram = this.createProgram(`
          precision highp float;
          precision highp sampler2D;
          varying vec2 vUv;
          uniform sampler2D u_velocity_texture;
          uniform sampler2D u_input_texture;
          uniform vec2 u_texel;
          uniform vec2 u_output_textel;
          uniform float u_dt;
          uniform float u_dissipation;

          vec4 bilerp (sampler2D sam, vec2 uv, vec2 tsize) {
            vec2 st = uv / tsize - 0.5;
            vec2 iuv = floor(st);
            vec2 fuv = fract(st);
            vec4 a = texture2D(sam, (iuv + vec2(0.5, 0.5)) * tsize);
            vec4 b = texture2D(sam, (iuv + vec2(1.5, 0.5)) * tsize);
            vec4 c = texture2D(sam, (iuv + vec2(0.5, 1.5)) * tsize);
            vec4 d = texture2D(sam, (iuv + vec2(1.5, 1.5)) * tsize);
            return mix(mix(a, b, fuv.x), mix(c, d, fuv.x), fuv.y);
          }

          void main () {
            vec2 coord = vUv - u_dt * bilerp(u_velocity_texture, vUv, u_texel).xy * u_texel;
            vec4 velocity = bilerp(u_input_texture, coord, u_output_textel);
            gl_FragColor = u_dissipation * velocity;
          }
        `);

        this.displayProgram = this.createProgram(`
          precision highp float;
          precision highp sampler2D;
          varying vec2 vUv;
          uniform float u_ratio;
          uniform float u_disturb_power;
          uniform sampler2D u_output_texture;
          uniform sampler2D u_velocity_texture;
          uniform sampler2D u_text_texture;
          uniform vec4 u_bg_color;

          void main () {
            float offset = texture2D(u_output_texture, vUv).r;
            vec2 velocity = texture2D(u_velocity_texture, vUv).xy;
            velocity += .001;

            vec2 img_uv = vUv;
            img_uv -= u_disturb_power * normalize(velocity) * offset;
            img_uv -= u_disturb_power * normalize(velocity) * offset;

            if (img_uv.x < 0.0 || img_uv.x > 1.0 || img_uv.y < 0.0 || img_uv.y > 1.0) {
              gl_FragColor = u_bg_color;
            } else {
              vec4 img = texture2D(u_text_texture, vec2(img_uv.x, 1. - img_uv.y));
              gl_FragColor = img;
            }
          }
        `);
      }

      createFBO(w, h) {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE0);
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, w, h, 0, gl.RGB, gl.FLOAT, null);

        const fbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        gl.viewport(0, 0, w, h);
        gl.clear(gl.COLOR_BUFFER_BIT);

        return {
          fbo,
          texture,
          width: w,
          height: h,
          attach: (id) => {
            gl.activeTexture(gl.TEXTURE0 + id);
            gl.bindTexture(gl.TEXTURE_2D, texture);
            return id;
          },
        };
      }

      createDoubleFBO(w, h) {
        let fbo1 = this.createFBO(w, h);
        let fbo2 = this.createFBO(w, h);
        return {
          width: w,
          height: h,
          texelSizeX: 1 / w,
          texelSizeY: 1 / h,
          read: () => fbo1,
          write: () => fbo2,
          swap: () => {
            [fbo1, fbo2] = [fbo2, fbo1];
          },
        };
      }

      initFBOs() {
        const w = Math.floor(this.res.w);
        const h = Math.floor(this.res.h);
        this.outputColor = this.createDoubleFBO(w, h);
        this.velocity = this.createDoubleFBO(w, h);
        this.divergence = this.createFBO(w, h);
        this.pressure = this.createDoubleFBO(w, h);
      }

      loadTexture() {
        const gl = this.gl;
        const scale = Math.min(window.devicePixelRatio || 1, 2) * 2;
        const texWidth = Math.min(this.canvas.width * scale, 4096);
        const texHeight = Math.min(this.canvas.height * scale, 4096);

        const offscreen = document.createElement("canvas");
        offscreen.width = texWidth;
        offscreen.height = texHeight;
        const ctx = offscreen.getContext("2d");

        const isDark = this.theme === 'dark';

        // Background
        ctx.fillStyle = isDark ? "#000000" : "#FFFFFF";
        ctx.fillRect(0, 0, texWidth, texHeight);

        // Draw AAICY Text
        ctx.fillStyle = isDark ? "#FFFFFF" : "#000000";
        ctx.font = `bold ${texHeight * 0.4}px system-ui, -apple-system, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("AAICY", texWidth / 2, texHeight / 2);

        this.imageTexture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.imageTexture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, offscreen);
      }

      setupEvents() {
        this.container.addEventListener("mousemove", (e) => {
          const rect = this.container.getBoundingClientRect();
          const x = e.clientX - rect.left;
          const y = e.clientY - rect.top;

          this.pointer.dx = 6 * (x - this.pointer.x);
          this.pointer.dy = 6 * (y - this.pointer.y);
          this.pointer.x = x;
          this.pointer.y = y;
          this.pointer.moved = true;
        });

        this.container.addEventListener("mouseleave", () => {
          this.pointer.moved = false;
        });

        const resizeHandler = () => {
          this.resizeCanvas();
          this.initFBOs();
          this.loadTexture();
        };

        window.addEventListener("resize", resizeHandler);
        this.cleanup = () => window.removeEventListener("resize", resizeHandler);
      }

      blit(target) {
        const gl = this.gl;
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(
          gl.ARRAY_BUFFER,
          new Float32Array([-1, -1, -1, 1, 1, 1, 1, -1]),
          gl.STATIC_DRAW
        );

        const indexBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
        gl.bufferData(
          gl.ELEMENT_ARRAY_BUFFER,
          new Uint16Array([0, 1, 2, 0, 2, 3]),
          gl.STATIC_DRAW
        );

        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(0);

        if (target == null) {
          gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        } else {
          gl.viewport(0, 0, target.width, target.height);
          gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        }

        gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
      }

      render() {
        if (!this.isRendering) return;
        if (!this.imageTexture) {
          this.animationFrame = requestAnimationFrame(() => this.render());
          return;
        }

        const gl = this.gl;
        const dt = 1 / 60;
        const canvasWidth = this.canvas.width;
        const canvasHeight = this.canvas.height;
        const dpr = this.dpr || 1;
        const cssWidth = canvasWidth / dpr;
        const cssHeight = canvasHeight / dpr;

        if (this.pointer.moved) {
          gl.useProgram(this.splatProgram.program);
          gl.uniform1i(this.splatProgram.uniforms.u_input_texture, this.velocity.read().attach(1));
          gl.uniform1f(this.splatProgram.uniforms.u_ratio, canvasWidth / canvasHeight);
          gl.uniform2f(
            this.splatProgram.uniforms.u_point,
            this.pointer.x / cssWidth,
            1 - this.pointer.y / cssHeight
          );
          gl.uniform3f(
            this.splatProgram.uniforms.u_point_value,
            this.pointer.dx,
            -this.pointer.dy,
            0
          );
          gl.uniform1f(this.splatProgram.uniforms.u_point_size, this.params.cursorSize * 0.001);
          this.blit(this.velocity.write());
          this.velocity.swap();

          gl.uniform1i(this.splatProgram.uniforms.u_input_texture, this.outputColor.read().attach(1));
          gl.uniform3f(this.splatProgram.uniforms.u_point_value, this.params.cursorPower * 0.001, 0, 0);
          this.blit(this.outputColor.write());
          this.outputColor.swap();
        }

        gl.useProgram(this.divergenceProgram.program);
        gl.uniform2f(this.divergenceProgram.uniforms.u_texel, this.velocity.texelSizeX, this.velocity.texelSizeY);
        gl.uniform1i(this.divergenceProgram.uniforms.u_velocity_texture, this.velocity.read().attach(1));
        this.blit(this.divergence);

        gl.useProgram(this.pressureProgram.program);
        gl.uniform2f(this.pressureProgram.uniforms.u_texel, this.velocity.texelSizeX, this.velocity.texelSizeY);
        gl.uniform1i(this.pressureProgram.uniforms.u_divergence_texture, this.divergence.attach(1));
        for (let i = 0; i < 16; i++) {
          gl.uniform1i(this.pressureProgram.uniforms.u_pressure_texture, this.pressure.read().attach(2));
          this.blit(this.pressure.write());
          this.pressure.swap();
        }

        gl.useProgram(this.gradientSubtractProgram.program);
        gl.uniform2f(this.gradientSubtractProgram.uniforms.u_texel, this.velocity.texelSizeX, this.velocity.texelSizeY);
        gl.uniform1i(this.gradientSubtractProgram.uniforms.u_pressure_texture, this.pressure.read().attach(1));
        gl.uniform1i(this.gradientSubtractProgram.uniforms.u_velocity_texture, this.velocity.read().attach(2));
        this.blit(this.velocity.write());
        this.velocity.swap();

        gl.useProgram(this.advectionProgram.program);
        gl.uniform2f(this.advectionProgram.uniforms.u_texel, this.velocity.texelSizeX, this.velocity.texelSizeY);
        gl.uniform2f(this.advectionProgram.uniforms.u_output_textel, this.velocity.texelSizeX, this.velocity.texelSizeY);
        gl.uniform1i(this.advectionProgram.uniforms.u_velocity_texture, this.velocity.read().attach(1));
        gl.uniform1i(this.advectionProgram.uniforms.u_input_texture, this.velocity.read().attach(1));
        gl.uniform1f(this.advectionProgram.uniforms.u_dt, dt * this.params.spreadSpeed);
        gl.uniform1f(this.advectionProgram.uniforms.u_dissipation, 0.97);
        this.blit(this.velocity.write());
        this.velocity.swap();

        gl.useProgram(this.advectionProgram.program);
        gl.uniform2f(this.advectionProgram.uniforms.u_output_textel, this.outputColor.texelSizeX, this.outputColor.texelSizeY);
        gl.uniform1i(this.advectionProgram.uniforms.u_input_texture, this.outputColor.read().attach(2));
        gl.uniform1f(this.advectionProgram.uniforms.u_dt, 8 * dt * this.params.spreadSpeed);
        gl.uniform1f(this.advectionProgram.uniforms.u_dissipation, 0.98);
        this.blit(this.outputColor.write());
        this.outputColor.swap();

        gl.useProgram(this.displayProgram.program);
        gl.uniform1i(this.displayProgram.uniforms.u_velocity_texture, this.velocity.read().attach(2));
        gl.uniform1f(this.displayProgram.uniforms.u_ratio, canvasWidth / canvasHeight);
        gl.uniform1f(this.displayProgram.uniforms.u_disturb_power, this.params.distortionPower);
        gl.uniform1i(this.displayProgram.uniforms.u_output_texture, this.outputColor.read().attach(1));

        const isDark = this.theme === 'dark';
        const bgColor = isDark ? [0, 0, 0, 1] : [1, 1, 1, 1];
        gl.uniform4f(this.displayProgram.uniforms.u_bg_color, ...bgColor);

        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, this.imageTexture);
        gl.uniform1i(this.displayProgram.uniforms.u_text_texture, 3);

        this.blit(null);

        this.animationFrame = requestAnimationFrame(() => this.render());
      }
    }

    const sim = new FluidSimulation(canvasRef.current, containerRef.current, currentTheme);

    return () => {
      sim.isRendering = false;
      if (sim.animationFrame) cancelAnimationFrame(sim.animationFrame);
      if (sim.cleanup) sim.cleanup();
    };
  }, [theme, resolvedTheme]);

  return (
    <div
      ref={containerRef}
      className="relative w-full h-[40vh] flex items-center justify-center overflow-hidden bg-white dark:bg-black cursor-crosshair border-t border-black/5 dark:border-white/10"
    >
      <canvas
        ref={canvasRef}
        className="block w-full h-full"
      />
    </div>
  );
}
