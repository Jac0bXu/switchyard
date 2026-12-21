# An isolated machine for threads: OpenCode, git and Node, running without root.
FROM node:22-bookworm-slim
ARG OPENCODE_VERSION=2.6.6
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep python3 build-essential openssh-client \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @opencode/cli@${OPENCODE_VERSION}
RUN mkdir /work && chown node:node /work
USER node
WORKDIR /work
RUN git config --global user.name "Switchyard worker" && git config --global user.email "worker@localhost" \
  && mkdir -p /home/node/.local/share/opencode
EXPOSE 4096
CMD ["opencode", "serve", "--hostname", "0.0.0.0", "--port", "4096"]
