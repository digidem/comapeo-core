# Testing Mapeo Core

## Integration tests

TODO!

### Server tests

`test-e2e/server.js` and `test-e2e/cloud-compat.js` test clients against a
[comapeo-cloud](https://github.com/digidem/comapeo-cloud) server.
`cloud-compat.js` checks that each version of core shipped in an app release
can add the server to a project and sync with the current version through it.
The server runs in one of three ways:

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
  node --test --test-force-exit test-e2e/server.js test-e2e/cloud-compat.js
```

To test against an image built for another architecture, also set
`DOCKER_DEFAULT_PLATFORM`, for example `linux/amd64`. When a test fails, the
last lines of its server's logs are printed.

When an app release ships a new version of core, add it as a devDependency
alias (`npm install -D --save-exact @comapeo/coreX.Y.Z@npm:@comapeo/core@X.Y.Z`)
and add it to `SHIPPED_VERSIONS` in `test-e2e/cloud-compat.js`.

## How to write tests

TODO!
