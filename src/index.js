import { onRequestGet } from "../functions/ultimosresultados.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/ultimosresultados" || url.pathname === "/ultimosresultados/") {
      return onRequestGet({ request, env, ctx });
    }
    return env.ASSETS.fetch(request);
  }
};