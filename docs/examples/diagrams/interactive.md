# Interactive diagrams

> A spike. A ` ```diagram ` block is a Mermaid diagram with a list of steps beside it: each step is a caption and the pieces that arrive with it. Click the arrows under a diagram, or click the diagram and use the arrow keys. Clicking a box goes to the step that brings it.

## One, two, three

The smallest one: three boxes, three steps. An arrow arrives on its own once both of its ends are showing.

```diagram
mermaid: |
  flowchart LR
    app[iOS app] -->|POST /session| server[Public server]
    server -->|connect_call| worker[Worker]
steps:
  - The phone opens the app.: [app]
  - It asks the public server for a session.: [server]
  - The server hands the call to a worker on your machine.: [worker]
```

## A request, end to end

A step can bring several pieces, name an arrow to give it a step of its own, light a group, and come back to a piece it showed before.

```diagram
mermaid: |
  flowchart TD
    app[iOS app]
    rt[Realtime API]
    subgraph public[Public network]
      web[bigwig web]
    end
    subgraph sandbox[Private sandbox]
      worker[bigwig worker]
      agent[Coding agent]
      bridge[Event bridge :9100]
    end
    app -->|WebRTC audio| rt
    app -->|POST /session| web
    web -->|connect_call| worker
    rt -->|run_task| worker
    worker -->|spawns| agent
    agent -->|events| bridge
    bridge -->|results| web
    web -->|cards| app
steps:
  - You talk to the app on your phone.: [app]
  - Audio streams to the Realtime API, which transcribes it and decides what to do.: [rt]
  - The app pairs with the public server, the only part that faces the internet.: [public, web]
  - The server connects the call to a worker inside your own sandbox.: [sandbox, worker]
  - When the model wants something done, it sends the worker a task.: [rt -> worker]
  - The worker spawns whichever coding agent you use, with your files.: [agent]
  - The agent reports what it does to a local bridge.: [bridge]
  - Results flow back out through the server.: [bridge -> web, web]
  - And land on your phone as cards, while the voice reads the answer.: [web -> app, app]
```

## A conversation

With no steps written, the arrows are the steps, in the order they were written, and each one's label is its caption. That suits a sequence diagram, which is already in order.

```diagram
mermaid: |
  sequenceDiagram
    participant A as App
    participant S as Server
    participant W as Worker
    A->>S: The app asks for a session
    S-->>A: The server answers with a token
    S->>W: The server connects the call to a worker
    W-->>S: The worker says it is ready
    S-->>A: The app is told to start talking
```

## A step that names something missing

A name the diagram does not have is said under it, not lost.

```diagram
mermaid: |
  flowchart LR
    a[Draft] --> b[Review] --> c[Ship]
steps:
  - Write it.: [a]
  - Someone reads it.: [b, reviewer]
  - Out it goes.: [c]
```
