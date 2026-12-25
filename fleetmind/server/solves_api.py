"""The Solver window's data: the last solves, and one solve in full when a page asks for it."""
from __future__ import annotations

import zlib

from fastapi import APIRouter
from fastapi.responses import JSONResponse, Response

from ..planning.record import retrace

# sim: a function returning the simulation of the moment; switching warehouse makes a new one
FRESH = {"Cache-Control": "no-store"}


def solves_router(sim) -> APIRouter:
    api = APIRouter()

    # plain functions: FastAPI runs them beside the simulation loop, not inside it
    @api.get("/api/solves")
    def solves():
        return JSONResponse({"solves": sim().fleet.planner.solves.list()}, headers=FRESH)

    @api.get("/api/solves/{sid}")
    def solve(sid: int):
        rec = sim().fleet.planner.solves.get(sid)
        if rec is None:
            return JSONResponse({"error": "That solve is no longer kept. The last 30 are."}, status_code=404, headers=FRESH)
        return Response(zlib.decompress(rec.pack()), media_type="application/json", headers=FRESH)

    @api.get("/api/solves/{sid}/rounds/{n}")
    def solve_round(sid: int, n: int):
        rec = sim().fleet.planner.solves.get(sid)
        got = rec and retrace(rec, n)
        if not got:
            return JSONResponse({"error": "That round cannot be traced again."}, status_code=404, headers=FRESH)
        return JSONResponse(got, headers=FRESH)

    return api
