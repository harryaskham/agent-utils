{
  description = "agent-utils package collator";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";

    pyproject-nix = {
      url = "github:pyproject-nix/pyproject.nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    uv2nix = {
      url = "github:pyproject-nix/uv2nix";
      inputs.pyproject-nix.follows = "pyproject-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    pyproject-build-systems = {
      url = "github:pyproject-nix/build-system-pkgs";
      inputs.pyproject-nix.follows = "pyproject-nix";
      inputs.uv2nix.follows = "uv2nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    web-search = {
      url = "path:./web-search";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.flake-utils.follows = "flake-utils";
      inputs.pyproject-nix.follows = "pyproject-nix";
      inputs.uv2nix.follows = "uv2nix";
      inputs.pyproject-build-systems.follows = "pyproject-build-systems";
    };

    linear-extra = {
      url = "path:./linear-extra";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.flake-utils.follows = "flake-utils";
      inputs.pyproject-nix.follows = "pyproject-nix";
      inputs.uv2nix.follows = "uv2nix";
      inputs.pyproject-build-systems.follows = "pyproject-build-systems";
    };

    ag = {
      url = "path:./ag";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # pi-wasm: in-browser Pi agent loop subproject (epic bd-f76cee). Node/Vite
    # subflake; only needs nixpkgs + flake-utils (no python/uv2nix toolchain).
    pi-wasm = {
      url = "path:./pi-wasm";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.flake-utils.follows = "flake-utils";
    };
  };

  outputs = { self, nixpkgs, flake-utils, web-search, linear-extra, pi-wasm, ag, ... }:
    let
      systems = nixpkgs.lib.systems.flakeExposed;
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in {
      # Independently usable Linux Home Manager service for the ag dashboard.
      inherit (ag) homeManagerModules;
      packages = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          skillServer = pkgs.rustPlatform.buildRustPackage {
            pname = "skill-server";
            version = "0.1.0";
            src = ./.;
            cargoLock.lockFile = ./Cargo.lock;
            cargoBuildFlags = [ "-p" "skill-server" ];
            cargoTestFlags = [ "-p" "skill-server" ];
          };
          piSession = pkgs.stdenvNoCC.mkDerivation {
            pname = "pi-session";
            version = "1.0.0";
            src = ./.;
            nativeBuildInputs = [ pkgs.nodejs_22 pkgs.git pkgs.openssh pkgs.makeWrapper ];
            dontBuild = true;
            doCheck = true;
            checkPhase = ''
              runHook preCheck
              export HOME=$(mktemp -d)
              patchShebangs scripts/pi-session.mjs
              node --test test/session-fork*.test.js
              runHook postCheck
            '';
            installPhase = ''
              mkdir -p $out/lib/pi-session/extensions/lib $out/lib/pi-session/scripts $out/bin
              cp package.json $out/lib/pi-session/
              cp -r extensions/lib/session-fork $out/lib/pi-session/extensions/lib/
              cp scripts/pi-session.mjs $out/lib/pi-session/scripts/
              makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/pi-session \
                --add-flags "$out/lib/pi-session/scripts/pi-session.mjs" \
                --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.git pkgs.openssh ]}
            '';
            meta.mainProgram = "pi-session";
          };
          # pi-fleet (bd-1da117): /fleet models from a shell, for agents and scripts.
          piFleet = pkgs.stdenvNoCC.mkDerivation {
            pname = "pi-fleet";
            version = "1.0.0";
            src = ./.;
            nativeBuildInputs = [ pkgs.nodejs_22 pkgs.makeWrapper ];
            dontBuild = true;
            doCheck = true;
            checkPhase = ''
              runHook preCheck
              export HOME=$(mktemp -d)
              node --test test/fleet-models.test.js test/chat-search.test.js
              runHook postCheck
            '';
            installPhase = ''
              mkdir -p $out/lib/pi-fleet/extensions/lib $out/lib/pi-fleet/scripts $out/bin
              echo '{ "type": "module" }' > $out/lib/pi-fleet/package.json
              cp extensions/lib/{fleet-models,session-splice-sources,daemon-chord}.js extensions/lib/chat-search*.js $out/lib/pi-fleet/extensions/lib/
              cp scripts/pi-fleet.mjs $out/lib/pi-fleet/scripts/
              makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/pi-fleet \
                --add-flags "$out/lib/pi-fleet/scripts/pi-fleet.mjs"
            '';
            # The installed command has every file it imports (it once missed one, and started nowhere).
            doInstallCheck = true;
            installCheckPhase = ''
              $out/bin/pi-fleet --help > /dev/null
              PI_DAEMON_STATE_DIR=$(mktemp -d) $out/bin/pi-fleet chats <<< '{"method":"search","query":"x"}' | grep -q '"hits":\[\]'
            '';
            meta.mainProgram = "pi-fleet";
          };
          # What makes and draws a widget's native parts (A2UI), each in one file.
          widgetsNative = pkgs.buildNpmPackage {
            pname = "widgets-native";
            version = "1.0.0";
            src = ./widgets/native;
            nodejs = pkgs.nodejs_22;
            npmDepsHash = "sha256-doSPHCDvfwlJZfxTxt4i0oMJkNjXeKVXxDMDpLzWKik=";
            npmFlags = [ "--ignore-scripts" ];
            installPhase = "cp -r ../dist $out";
          };
          # Widgets an agent makes for a person, live in the chat (bd-b26e10): an MCP server over stdio.
          widgetsMcp = pkgs.stdenvNoCC.mkDerivation {
            pname = "widgets-mcp";
            version = "1.0.0";
            src = ./.;
            nativeBuildInputs = [ pkgs.nodejs_22 pkgs.makeWrapper ];
            dontBuild = true;
            doCheck = true;
            checkPhase = ''
              runHook preCheck
              export HOME=$(mktemp -d)
              cp -r ${widgetsNative} widgets/dist
              node --test test/widgets.test.js
              runHook postCheck
            '';
            installPhase = ''
              mkdir -p $out/lib/widgets $out/bin
              cp widgets/*.{mjs,js,html} $out/lib/widgets/
              cp -r ${widgetsNative} $out/lib/widgets/dist
              makeWrapper ${pkgs.nodejs_22}/bin/node $out/bin/widgets-mcp \
                --add-flags "--disable-warning=ExperimentalWarning $out/lib/widgets/server.mjs"
            '';
            # The installed command has every file it reads.
            doInstallCheck = true;
            installCheckPhase = ''
              echo '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"ui://widgets/page"}}' \
                | WIDGETS_DIR=$(mktemp -d) $out/bin/widgets-mcp | grep -q 'text/html;profile=mcp-app'
              echo '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"make","arguments":{"name":"x","ui":"root = Text(\"Hello\")"}}}' \
                | WIDGETS_DIR=$(mktemp -d) $out/bin/widgets-mcp | grep -q '"org.a2ui/ui":{"messages":'
            '';
            meta.mainProgram = "widgets-mcp";
          };
          allPackages = [
            piSession
            piFleet
            widgetsMcp
            web-search.packages.${system}.web-search-mcp
            linear-extra.packages.${system}.linear-extra-mcp
            skillServer
            ag.packages.${system}.ag
          ];
          withoutChecks = package: package.overrideAttrs (_: {
            doCheck = false;
          });
          webSearchUnchecked = withoutChecks web-search.packages.${system}.web-search-mcp;
          linearExtraUnchecked = withoutChecks linear-extra.packages.${system}.linear-extra-mcp;
          skillServerUnchecked = withoutChecks skillServer;
          agUnchecked = withoutChecks ag.packages.${system}.ag;
          uncheckedPackages = [
            (withoutChecks piSession)
            (withoutChecks piFleet)
            (withoutChecks widgetsMcp)
            webSearchUnchecked
            linearExtraUnchecked
            skillServerUnchecked
            agUnchecked
          ];
          # pi-daemon Durable extension modules (bd-832b7a, bd-647b05). `$out/tts.mjs`
          # and `$out/media.mjs` are the modules a pi-daemon profile lists under
          # `extensions:`; they load the shared agent-utils libraries from
          # `$out/extensions`. Playback
          # binaries are recorded as absolute paths so the worker's PATH does not
          # need Pulse tools.
          durableExtensions = pkgs.runCommand "agent-utils-durable-extensions" {
            nativeBuildInputs = [ pkgs.nodejs ];
          } ''
            mkdir -p $out
            cp -r ${./extensions} $out/extensions
            chmod -R u+w $out
            echo '{ "type": "module" }' > $out/package.json
            ${pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
              echo '{ "pacat": "${pkgs.pulseaudio}/bin/pacat", "pactl": "${pkgs.pulseaudio}/bin/pactl", "ffmpeg": "${pkgs.ffmpeg-headless}/bin/ffmpeg", "ffprobe": "${pkgs.ffmpeg-headless}/bin/ffprobe" }' > $out/extensions/durable/runtime-paths.json
            ''}
            echo 'export * from "./extensions/durable/tts.mjs";' > $out/tts.mjs
            # Sharing, one-shot audio descriptions and Tendril capture.
            echo 'export * from "./extensions/durable/media.mjs";' > $out/media.mjs
            # An image budget for model requests (bd-cf6146).
            echo 'export * from "./extensions/durable/image-budget.mjs";' > $out/image-budget.mjs
            # /loop, /after, /cron and /goal as Durable background tasks.
            echo 'export * from "./extensions/durable/loop.mjs";' > $out/loop.mjs
            # /call, /stt and /ptt run by the daemon (bd-6ffaf9).
            echo 'export * from "./extensions/durable/voice.mjs";' > $out/voice.mjs
            # Cacophony visiting registration (needs pi-daemon's per-session environment).
            echo 'export * from "./extensions/durable/cacophony.mjs";' > $out/cacophony.mjs
            # agent-utils' TUI tool extensions (search_web, android).
            echo 'export * from "./extensions/durable/tools.mjs";' > $out/tools.mjs
            # interactive_choice and async_choice on pi-daemon's questions (pi-daemon 1.13).
            echo 'export * from "./extensions/durable/choice.mjs";' > $out/choice.mjs
            # pi-git: each session's git state after each turn, /git (pi-daemon's module observer).
            echo 'export * from "./extensions/durable/git.mjs";' > $out/git.mjs
            # /context 500k: a per-session context limit (opt-in: list it in a profile).
            echo 'export * from "./extensions/durable/context-limit.mjs";' > $out/context-limit.mjs
            # Visual thoughts painted once per session into its backdrop UI slot (pi-daemon 1.15).
            echo 'export * from "./extensions/durable/visual-thoughts.mjs";' > $out/visual-thoughts.mjs
            # /splice: copy turns of another session (any host's pi-daemon, or TUI Pi) into this one.
            echo 'export * from "./extensions/durable/splice.mjs";' > $out/splice.mjs
            # /fleet models: which sessions across the fleet use a model; --switch moves them (bd-1da117).
            echo 'export * from "./extensions/durable/fleet.mjs";' > $out/fleet.mjs
            # Search over what was said, in this chat and every other; /search (bd-571b63).
            echo 'export * from "./extensions/durable/chats.mjs";' > $out/chats.mjs
            # Which widgets stay in view above the message field (docs/widgets.md).
            echo 'export * from "./extensions/durable/widgets.mjs";' > $out/widgets.mjs
            # The modules must load with nothing but Node built-ins.
            HOME=$TMPDIR node --input-type=module -e "
              const m = await import('$out/tts.mjs');
              if (typeof m.observe !== 'function' || typeof m.commands?.tts?.run !== 'function' || typeof m.commands?.narrate?.run !== 'function') process.exit(1);
              const media = await import('$out/media.mjs');
              const names = (media.extension?.tools ?? []).map((tool) => tool.name).join(',');
              if (media.extension?.name !== 'agent-utils-media' || names !== 'image_share,audio_share,audio_describe') process.exit(1);
              const budget = await import('$out/image-budget.mjs');
              if (budget.extension?.name !== 'agent-utils-image-budget' || budget.extension.hooks?.length !== 0) process.exit(1);
              const voice = await import('$out/voice.mjs');
              if (typeof voice.commands?.video?.run !== 'function') process.exit(1);
              if (typeof voice.commands?.audio?.run !== 'function' || !voice.extension.tasks.some(t => t.definition.name === 'agent-utils.audio-stream')) process.exit(1);
              const loop = await import('$out/loop.mjs');
              const tuiTools = await import('$out/tools.mjs');
              if (!tuiTools.extension?.tools?.some((tool) => tool.name === 'search_web')) process.exit(1);
              const caco = await import('$out/cacophony.mjs');
              const choice = await import('$out/choice.mjs');
              const choiceTools = (choice.extension?.tools ?? []).map((tool) => tool.name).join(',');
              if (choice.extension?.tasks?.[0]?.definition?.name !== 'agent-utils.async-choice' || choiceTools !== 'interactive_choice,async_choice,async_choice_status,async_choice_cancel') process.exit(1);
              const choiceClient = await import('$out/extensions/durable/choice-client.js');
              if (typeof choiceClient.default !== 'function') process.exit(1);
              const contextLimit = await import('$out/context-limit.mjs');
              const thoughts = await import('$out/visual-thoughts.mjs');
              if (typeof thoughts.observe !== 'function' || typeof thoughts.commands?.thoughts?.run !== 'function') process.exit(1);
              if (typeof contextLimit.observe !== 'function' || typeof contextLimit.commands?.context?.run !== 'function') process.exit(1);
              const splice = await import('$out/splice.mjs');
              if (typeof splice.commands?.splice?.run !== 'function') process.exit(1);
              const fleet = await import('$out/fleet.mjs');
              if (typeof fleet.commands?.fleet?.run !== 'function') process.exit(1);
              const chats = await import('$out/chats.mjs');
              if (chats.extension?.tools?.length !== 2 || typeof chats.commands?.search?.run !== 'function') process.exit(1);
              const git = await import('$out/git.mjs');
              if (typeof git.observe !== 'function' || typeof git.commands?.git?.run !== 'function') process.exit(1);
              const gitClient = await import('$out/extensions/durable/git-client.js');
              if (typeof gitClient.default !== 'function') process.exit(1);
              const loopClient = await import('$out/extensions/durable/loop-client.js');
              if (typeof loopClient.default !== 'function' || typeof loopClient.loopStatus !== 'function') process.exit(1);
              if (caco.extension?.sections?.[0]?.key !== 'cacophony' || typeof caco.commands?.['caco-agent-register']?.run !== 'function' || typeof caco.observe !== 'function') process.exit(1);
              const loopTools = (loop.extension?.tools ?? []).map((tool) => tool.name).join(',');
              const loopTasks = (loop.extension?.tasks ?? []).map((task) => task.definition?.name).join(',');
              if (loopTasks !== 'agent-utils.loop,agent-utils.goal,agent-utils.goal-resume' || loop.extension?.hooks?.[0]?.task !== 'pi.generation' || typeof loop.extension.hooks[0].handlers?.onYield !== 'function' || typeof loop.commands?.loop?.run !== 'function' || typeof loop.commands?.loops?.run !== 'function' || typeof loop.commands?.goal?.run !== 'function' || (loop.extension?.sections ?? []).length !== 0 || loopTools !== 'create_loop,list_loops,stop_loop,create_cron,list_crons,update_cron,delete_cron,goal_done') process.exit(1);
            "
          '';
          uncheckedJoin = pkgs.symlinkJoin {
            name = "agent-utils-unchecked";
            paths = uncheckedPackages;
            # CLI aggregate: shared Rust cdylibs from sibling packages may use
            # identical generic paths (for example lib/libhtml2md.so).
            pathsToLink = [ "/bin" ];
          };
        in {
          default = pkgs.symlinkJoin {
            name = "agent-utils";
            paths = allPackages;
            pathsToLink = [ "/bin" ];
          };
          pi-session = piSession;
          pi-session-unchecked = withoutChecks piSession;
          widgets-mcp = widgetsMcp;
          widgets-mcp-unchecked = withoutChecks widgetsMcp;
          pi-fleet = piFleet;
          pi-fleet-unchecked = withoutChecks piFleet;
          ag = ag.packages.${system}.ag;
          ag-unchecked = agUnchecked;
          all = self.packages.${system}.default;
          unchecked = uncheckedJoin;
          all-unchecked = uncheckedJoin;
          web-search-mcp = web-search.packages.${system}.web-search-mcp;
          web-search-mcp-unchecked = webSearchUnchecked;
          linear-extra-mcp = linear-extra.packages.${system}.linear-extra-mcp;
          linear-extra-mcp-unchecked = linearExtraUnchecked;
          skill-server = skillServer;
          skill-server-unchecked = skillServerUnchecked;
          skill-search = skillServer;
          skill-search-unchecked = skillServerUnchecked;
          # pi-wasm browser bundle (static site) + local serve wrapper. Kept out
          # of the `default`/`all` symlinkJoin because it is a web bundle, not a
          # bin. Build: `nix build .#pi-wasm`. Serve: `nix run .#pi-wasm-serve`.
          pi-wasm = pi-wasm.packages.${system}.pi-wasm;
          durable-extensions = durableExtensions;
          pi-wasm-serve = pi-wasm.packages.${system}.pi-wasm-serve;
        } // nixpkgs.lib.optionalAttrs (system == "aarch64-darwin") {
          # ag.app (ag/macos), built with the host's Xcode; kept out of `default`, which is the command-line tools.
          ag-app = ag.lib.macApp pkgs (ag.lib.revisionDate self);
        });

      # Consumer overlay for the remaining agent-utils binaries. Standalone
      # applications such as Slick, Annum, and Cost own their own overlays.
      overlays.default = final: prev: let
        packages = self.packages.${prev.system};
      in {
        agent-utils = packages.unchecked;
        pi-session = packages.pi-session-unchecked;
        pi-fleet = packages.pi-fleet-unchecked;
        widgets-mcp = packages.widgets-mcp-unchecked;
        ag = packages.ag-unchecked;
        # Null but on Apple silicon.
        ag-app = packages.ag-app or null;
        web-search-mcp = packages.web-search-mcp-unchecked;
        linear-extra-mcp = packages.linear-extra-mcp-unchecked;
        skill-server = packages.skill-server-unchecked;
        skill-search = packages.skill-search-unchecked;
      };
      overlays.unchecked = self.overlays.default;

      apps = forAllSystems (system: {
        default = {
          type = "app";
          program = "${self.packages.${system}.web-search-mcp}/bin/web-search-mcp";
        };
        ag = {
          type = "app";
          program = "${self.packages.${system}.ag}/bin/ag";
        };
        pi-session = {
          type = "app";
          program = "${self.packages.${system}.pi-session}/bin/pi-session";
        };
        widgets-mcp = {
          type = "app";
          program = "${self.packages.${system}.widgets-mcp}/bin/widgets-mcp";
        };
        pi-fleet = {
          type = "app";
          program = "${self.packages.${system}.pi-fleet}/bin/pi-fleet";
        };
        web-search-mcp = self.apps.${system}.default;
        linear-extra-mcp = {
          type = "app";
          program = "${self.packages.${system}.linear-extra-mcp}/bin/linear-extra-mcp";
        };
        skill-server = {
          type = "app";
          program = "${self.packages.${system}.skill-server}/bin/skill-server";
        };
        skill-search = {
          type = "app";
          program = "${self.packages.${system}.skill-server}/bin/skill-search";
        };
        pi-wasm-serve = {
          type = "app";
          program = "${self.packages.${system}.pi-wasm-serve}/bin/pi-wasm-serve";
        };
      });

      checks = forAllSystems (system: {
        pi-session = self.packages.${system}.pi-session;
        pi-fleet = self.packages.${system}.pi-fleet;
        widgets-mcp = self.packages.${system}.widgets-mcp;
        ag = ag.packages.${system}.ag;
        ag-dash-module = ag.checks.${system}.ag-dash-module;
      });

      devShells = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in {
          default = pkgs.mkShell {
            packages = [
              pkgs.nixd
              pkgs.nixfmt-rfc-style
              pkgs.cargo
              pkgs.rustc
              pkgs.rustfmt
              pkgs.clippy
              # bd-ce9baf: GitHub Actions workflow linter. `npm run lint:workflows`
              # uses actionlint when it is on PATH (as it is inside this shell)
              # for full semantic checks, and falls back to a YAML well-formedness
              # check otherwise.
              pkgs.actionlint
              # bd-7eb473: CI runs every job via `nix develop --command` on the
              # azure-ephemeral runners (Nix preinstalled, but no system
              # toolchains — e.g. `cc`/node are absent), so the devShell must
              # provide all CI toolchains. rust (cargo/rustc/rustfmt/clippy) + cc
              # (from stdenv) + actionlint are already above; add nodejs for the
              # JS jobs and cargo-audit for the dependency-audit job. (CI used
              # node 20, but nodejs_20 is EOL/insecure in nixpkgs; node 22 LTS is
              # API-compatible for the node:test suite — validated green.)
              pkgs.nodejs_22
              pkgs.cargo-audit
            ];
          };
        });
    };
}
