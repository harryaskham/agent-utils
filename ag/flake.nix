{
  description = "Agent speech, images, audio, choices, health, mail, sessions and the speech switchboard across configured nodes";
  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
  outputs = { self, nixpkgs }: let
    systems = nixpkgs.lib.systems.flakeExposed;
    each = nixpkgs.lib.genAttrs systems;
    source = nixpkgs.lib.cleanSourceWith {
      src = ./.;
      filter = path: type:
        # (suplex: the Suplex plugin is one JavaScript file run from the source, and is no part of ag. macos: the Mac
        # app, a package of its own.)
        !(builtins.elem (builtins.baseNameOf path) [ "target" "result" "suplex" "macos" ])
        && nixpkgs.lib.cleanSourceFilter path type;
    };
  in {
    homeManagerModules.ag-dash = import ./nix/home-manager.nix { inherit self; };
    homeManagerModules.default = self.homeManagerModules.ag-dash;
    # The Mac app (macos/) for a revision's date; null where a tree with changes has none. For the flake this one is an
    # input of: an input by relative path does not know its repository's revision.
    lib.macApp = pkgs: date: import ./nix/mac-app.nix { inherit pkgs date; };
    lib.revisionDate = flake: if !(flake ? rev) then null else let part = a: b: builtins.substring a b flake.lastModifiedDate; in
      "${part 0 4}-${part 4 2}-${part 6 2}T${part 8 2}:${part 10 2}:${part 12 2}Z";
    packages = each (system: let pkgs = nixpkgs.legacyPackages.${system}; in rec {
      ag = pkgs.rustPlatform.buildRustPackage {
        pname = "ag";
        version = "0.25.0";
        src = source;
        cargoDeps = (pkgs.rustPlatform.importCargoLock.override {
          fetchurl = attrs: pkgs.fetchurl (attrs // {
            url = builtins.replaceStrings
              [ "https://crates.io/api/v1/crates/" ]
              [ "https://static.crates.io/crates/" ] attrs.url;
          });
        }) {
          lockFile = ./Cargo.lock;
          outputHashes = {
            "mcp-cli-core-0.0.1" = "sha256-IZ9SX1iUWYv8mUufYVWiEOvVC55peViCnGTcdqpCMBs=";
            "configurable-cli-0.1.0" = "sha256-IVudlEigzZUpuBjCE5V/CB6Z/C3I7MN8DwxGND31/L0=";
          };
        };
        nativeBuildInputs = [ pkgs.makeWrapper pkgs.installShellFiles ];
        nativeCheckInputs = [ pkgs.rsync pkgs.python3 pkgs.git ];
        postInstall = ''
          installShellCompletion --cmd ag \
            --bash <($out/bin/ag completions bash) \
            --zsh <($out/bin/ag completions zsh) \
            --fish <($out/bin/ag completions fish)
          # pactl (the switchboard reads Pulse with it) after the user's own.
          wrapProgram $out/bin/ag --prefix PATH : ${pkgs.lib.makeBinPath ([ pkgs.openssh pkgs.rsync ] ++ pkgs.lib.optionals pkgs.stdenv.isLinux [ pkgs.xdg-utils ])} ${pkgs.lib.optionalString pkgs.stdenv.isLinux "--suffix PATH : ${pkgs.lib.makeBinPath [ pkgs.pulseaudio ]}"}
          mkdir -p $out/share/doc/ag
          cp README.md acceptance.json gallery-acceptance.json fleet-acceptance.json tts-dash-acceptance.json audio-acceptance.json canvas-acceptance.json switchboard-acceptance.json sessions-acceptance.json mail-acceptance.json dash-acceptance.json $out/share/doc/ag/
          cp fonts/LICENSE.txt $out/share/doc/ag/fonts-LICENSE.txt
        '';
        meta = {
          description = "Agent speech, images, audio, choices and health across your machines";
          mainProgram = "ag";
          license = pkgs.lib.licenses.mit;
          platforms = pkgs.lib.platforms.unix;
        };
      };
      default = ag;
    } // nixpkgs.lib.optionalAttrs (system == "aarch64-darwin") {
      ag-app = self.lib.macApp pkgs (self.lib.revisionDate self);
    });
    apps = each (system: rec {
      ag = { type = "app"; program = "${self.packages.${system}.ag}/bin/ag"; };
      default = ag;
    });
    checks = each (system: {
      inherit (self.packages.${system}) ag;
      # The Suplex plugin (suplex/ag.mjs): what stands after a tab, which tabs are things, what is said of
      # them. Its other tests need a Suplex daemon and its SDK: skipped here, and saying so.
      suplex = nixpkgs.legacyPackages.${system}.runCommand "ag-suplex-check" {
        nativeBuildInputs = [ nixpkgs.legacyPackages.${system}.nodejs ];
      } ''
        node --test ${./suplex}/ag.test.mjs
        touch $out
      '';
      ag-dash-module = import ./nix/module-test.nix {
        pkgs = nixpkgs.legacyPackages.${system};
        module = self.homeManagerModules.ag-dash;
      };
    });
    devShells = each (system: let pkgs = nixpkgs.legacyPackages.${system}; in {
      default = pkgs.mkShell { packages = with pkgs; [ cargo rustc rustfmt clippy openssh rsync ]; };
    });
  };
}
