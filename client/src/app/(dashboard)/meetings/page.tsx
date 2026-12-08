"use client"
import MeetingCard from '@/components/dashboard/MeetingCard'
import { useProject } from '@/components/ProjectProvider'
import { Button } from '@/components/ui/button'
import { useDeleteMeeting, useMeetings } from '@/hooks/use-meetings'
import useRefetch from '@/hooks/use-refetch'
import { Badge, Clock } from 'lucide-react'
import Link from 'next/link'
import React from 'react'
import { toast } from 'sonner'

const MeetingPage = () => {
    const { projectId } = useProject()
    const {data:meetings, isLoading} = useMeetings(projectId as string)
    const deleteMeeting = useDeleteMeeting();
    const refetch = useRefetch()
    return (
        <>
            <MeetingCard />
            <div className="h-6"></div>
            <h1 className='text-xl font-semibold'>Meetings</h1>
            <div className="h-1"></div>
            {meetings && meetings.length === 0 && <div>No meetings found</div>}
            {isLoading && <div>Loading...</div>}
            <ul className='divide-y divide-gray-200'>
                {meetings?.map((meeting: any) => (
                    <li key={meeting.id} className='flex items-center justify-between py-5 gap-x-6'>
                        <div>
                            <div className='min-w-0 '>
                                <div className='flex items-center gap-2 '>
                                    <Link href={`/meetings/${meeting.id}`} className='text-sm font-semibold  hover:underline'>
                                        {meeting.name}
                                    </Link>
                                    {meeting.status === 'PROCESSING' && (
                                        <span className='inline-flex items-center gap-1 rounded-full bg-yellow-500/15 px-2 py-0.5 text-xs font-medium text-yellow-600 dark:text-yellow-400'>
                                            <Clock className='h-3 w-3' />
                                            Processing...
                                        </span>
                                    )}
                                </div>
                            </div>
                            <div className='flex items-center text-xs text-gray-500 gap-x-2'>
                                <p className='whitespace-nowrap'>
                                    {new Date(meeting.createdAt).toLocaleDateString()}
                                </p>

                                <p className='truncate'>
                                    {meeting.issues?.length || 0} issues
                                </p>
                            </div>
                        </div>
                        <div className='flex items-center felx-none gap-x-4'>
                            <Link href={`/meetings/${meeting.id}`} className='text-sm font-semibold'>
                                <Button variant={'outline'} >
                                    View
                                </Button>
                            </Link>
                            <Button size={'sm'} disabled={deleteMeeting.isPending} variant={'destructive'} onClick={() => {
                                deleteMeeting.mutate({ meetingId: meeting.id, projectId: (projectId as string) || "" }, {
                                    onSuccess: () => {
                                        toast.success('Meeting deleted successfully')
                                        refetch()
                                    },
                                    onError: () => {
                                        toast.error('Failed to delete meeting')
                                    }
                                })
                            }} >
                                Delete
                            </Button>
                        </div>
                    </li>
                ))}
            </ul>
        </>
    )
}

export default MeetingPage