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
`server.js` need direct access to the server, so they always run it in-process.

To run the tests against an image:

```sh
LOCAL_SERVER_IMAGE=<image> node --test --test-force-exit test-e2e/server.js
```

To test against an image built for another architecture, also set
`DOCKER_DEFAULT_PLATFORM`, for example `linux/amd64`. When a test fails, the
last lines of its server's logs are printed.

CI runs `server.js` against each comapeo-cloud release listed in
`test-e2e/server-images.json`, oldest first, so that a core release is checked
against the server versions that may be deployed. The Fly tests deploy the last
(newest) release in the list. A weekly workflow, `server-images.yml`, opens
a pull request when a comapeo-cloud release is missing: the list holds the newest
patch release of each minor version, from the oldest version in the file on. A
release pull request fails while the list is out of date, and other pull
requests show a warning. To update it by hand, run
`node scripts/update-server-images.js`. To stop testing an old server version,
remove it from the start of the list. Prereleases are left out, because they are not
deployed on servers people use.

## How to write tests

TODO!
