"use strict";

const path = require("path");
const webpack = require("webpack");
const CopyWebpackPlugin = require("copy-webpack-plugin");
const HtmlWebpackTagsPlugin = require("html-webpack-tags-plugin");

let pnp;
try {
  pnp = require("pnpapi");
} catch (error) {
  // not in PnP; not a problem
}

let cesiumSource;
if (pnp) {
  // Cesium Webpack Plugin using Pnp
  const topLevelLocation = pnp.getPackageInformation(
    pnp.topLevel
  ).packageLocation;
  cesiumSource = path.resolve(
    pnp.resolveToUnqualified("cesium", topLevelLocation, {
      considerBuiltins: false,
    }),
    "Source"
  );
} else {
  // Cesium Webpack Plugin using normal module
  cesiumSource = "node_modules/cesium/Source";
}

let amd = false;
try {
  const cesiumPackageJson = require(path.resolve(
    cesiumSource,
    "..",
    "package.json"
  ));
  const versionStr = cesiumPackageJson.version.split(".");
  const version = parseFloat(versionStr[0] + "." + versionStr[1]);
  amd = version < 1.63;
} catch (e) {
  // ignore
}

// Multi-compiler bundlers (Next.js runs separate client/server/edge-server
// compilers off one webpack() call) name each compiler via compiler.options.name.
// Cesium is a browser-only lib, and the asset copy only needs to happen once,
// so every compiler except the client one is a no-op. Single-compiler setups
// (CRA, plain webpack) never set this name and are unaffected.
function isClientCompiler(compiler) {
  const { name } = compiler.options;
  return !name || name === "client";
}

// html-webpack-plugin (and therefore html-webpack-tags-plugin, which requires
// it) has no equivalent in frameworks that don't emit an HTML file from
// webpack itself (Next.js App Router, for one) — there's no <script>/<link>
// tag to inject into. Detect it instead of assuming it's there, so this
// plugin degrades to "copy assets + bundle cesium normally" rather than
// throwing when it's absent.
function hasHtmlWebpackPlugin(compiler) {
  return (compiler.options.plugins || []).some(
    (plugin) => plugin && plugin.constructor && plugin.constructor.name === "HtmlWebpackPlugin"
  );
}

class CesiumWebpackPlugin {
  constructor(options = {}) {
    this.options = {
      loadPartially: false,
      loadCSSinHTML: true,
      cesiumPath: "cesium",
      // Absolute filesystem directory to copy assets into, overriding the
      // default "relative to webpack's output.path" destination. Needed for
      // frameworks where output.path isn't the served static root — e.g.
      // Next.js builds into .next/, but only files under public/ are ever
      // served, so Next consumers should pass
      // `outputPath: path.join(__dirname, "public", cesiumPath)`.
      // cesiumPath itself always stays the URL prefix used for
      // CESIUM_BASE_URL and any injected tag src, regardless of outputPath.
      outputPath: null,
      ...options,
    };
  }

  apply(compiler) {
    if (!isClientCompiler(compiler)) return;

    const { loadPartially, loadCSSinHTML, cesiumPath, outputPath } = this.options;
    const destDir = outputPath || cesiumPath;
    const prod = compiler.options.mode === "production";
    const injectHtmlTags = loadCSSinHTML && hasHtmlWebpackPlugin(compiler);

    if (loadPartially) {
      // https://github.com/AnalyticalGraphicsInc/cesium-webpack-example
      // https://cesium.com/docs/tutorials/cesium-and-webpack/

      if (prod) {
        // Strip cesium pragmas
        compiler.options.module.rules.push({
          test: /.js$/,
          enforce: "pre",
          // Resolve against the consumer's project root (compiler.context),
          // not this plugin's own __dirname — cesiumSource is a path relative
          // to the app's node_modules, and CopyWebpackPlugin's `from` above
          // resolves the same way implicitly via its own context default.
          include: path.resolve(compiler.context, cesiumSource),
          sideEffects: false,
          use: [
            {
              loader: "strip-pragma-loader",
              options: {
                pragmas: {
                  debug: false,
                },
              },
            },
          ],
        });
      }

      compiler.options.resolve.alias = {
        ...compiler.options.resolve.alias,
        cesium$: "cesium/Cesium",
        cesium: "cesium/Source",
      };

      new CopyWebpackPlugin({
        patterns: [
          {
            from: path.join(cesiumSource, "../Build/Cesium/Workers"),
            to: path.join(destDir, "Workers"),
            // These are standalone prebuilt scripts the browser loads directly
            // as Workers, not files webpack compiled — marking them
            // pre-minimized stops the production minifier from trying to
            // parse (and choking on) their bare import/export syntax.
            info: { minimized: true },
          },
          {
            from: path.join(cesiumSource, "../Build/Cesium/ThirdParty"),
            to: path.join(destDir, "ThirdParty"),
            info: { minimized: true },
          },
          {
            from: path.join(cesiumSource, "Assets"),
            to: path.join(destDir, "Assets"),
            info: { minimized: true },
          },
          {
            from: path.join(cesiumSource, "Widgets"),
            to: path.join(destDir, "Widgets"),
            info: { minimized: true },
          },
        ],
      }).apply(compiler);

      if (injectHtmlTags) {
        new HtmlWebpackTagsPlugin({
          append: false,
          tags: [path.join(cesiumPath, "Widgets", "widgets.css")],
        }).apply(compiler);
      }

      new webpack.DefinePlugin({
        CESIUM_BASE_URL: JSON.stringify(cesiumPath),
      }).apply(compiler);

      if (amd) {
        compiler.options.output = {
          ...compiler.options.output,
          // Needed to compile multiline strings in Cesium
          sourcePrefix: "",
        };

        compiler.options.amd = {
          ...compiler.options.amd,
          // Enable webpack-friendly use of require in Cesium
          toUrlUndefined: true,
        };
      }

      // webpack 5 no longer supports node.fs; use resolve.fallback instead
      compiler.options.resolve.fallback = {
        ...compiler.options.resolve.fallback,
        fs: false,
      };
    } else {

      new CopyWebpackPlugin({
        patterns: [
          {
            from: path.join(
              cesiumSource,
              `../Build/Cesium${prod ? "" : "Unminified"}`
            ),
            to: destDir,
            info: { minimized: true },
          },
        ],
      }).apply(compiler);

      // Loading the whole prebuilt Cesium.js as an external <script> (global
      // `Cesium`) only makes sense when something actually emits that script
      // tag. Without html-webpack-plugin there's nothing to inject it into —
      // fall back to letting webpack bundle the `cesium` package normally
      // (its own package.json exports/module fields resolve to real ES
      // modules, so this just works without an alias or externals entry).
      if (hasHtmlWebpackPlugin(compiler)) {
        new HtmlWebpackTagsPlugin({
          append: false,
          tags: [
            ...(loadCSSinHTML ? ["cesium/Widgets/widgets.css"] : []),
            path.join(cesiumPath, "Cesium.js"),
          ],
        }).apply(compiler);

        compiler.options.externals = {
          ...compiler.options.externals,
          cesium: "Cesium",
        };
      }

      new webpack.DefinePlugin({
        CESIUM_BASE_URL: JSON.stringify(cesiumPath),
      }).apply(compiler);
    }
  }
}

module.exports = CesiumWebpackPlugin;
