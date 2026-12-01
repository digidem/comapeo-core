# Testing Mapeo Core

## Integration tests

TODO!

### Server tests

`test-e2e/server.js` tests clients against a
[comapeo-cloud](https://github.com/digidem/comapeo-cloud) server. The server runs in one of three ways:

| Environment                              | Server                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| (none)                                   | In-process, from the `@comapeo/cloud` devDependency                                      |
| `LOCAL_SERVER_IMAGE=<image>`             | `docker run <image>` on this machine, over plain http on localhost; needs Docker         |
| `REMOTE_TEST_SERVER=true`                | Deploys `REMOTE_SERVER_IMAGE` to Fly; needs `flyctl` and `FLY_API_TOKEN`                 |

Set only one of `LOCAL_SERVER_IMAGE` and `REMOTE_TEST_SERVER`. A few tests in
`server.js` need to stop the server, so they always run it in-process.

comapeo-cloud's CI tests a candidate image like this:

```sh
npm ci
LOCAL_SERVER_IMAGE=ghcr.io/digidem/comapeo-cloud-ci:<tag> \
  node --test --test-force-exit test-e2e/server.js
```

To test against an image built for another architecture, also set
`DOCKER_DEFAULT_PLATFORM`, for example `linux/amd64`. When a test fails, the
last lines of its server's logs are printed.

Core's CI runs `server.js` against each released comapeo-cloud image
(`.github/workflows/server-release-test.yml`), so that a core release is checked
against the server versions that may be deployed. The list of images is in the
workflow file; add each comapeo-cloud release to it. Pre-releases are not
included. A weekly workflow (`.github/workflows/cloud-releases-check.yml`) opens
an issue when a release is missing from the list.

## How to write tests

TODO!
